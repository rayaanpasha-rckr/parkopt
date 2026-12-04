// find_customer_records: one read-only search across sessions, LPR, payments and Contract Parker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SimDesignaApi } from '../src/api/designa-api.ts';
import { createSim } from '../src/core/sim.ts';
import { SEC } from '../src/core/clock.ts';
import { generateWorld } from '../src/seed/generate.ts';
import { loadSop } from '../src/agent/orchestrator.ts';
import { runTool, type ToolEnv } from '../src/agent/tools.ts';
import { brief } from '../src/agent/context.ts';

function at(scenarioId: string) {
  const r = generateWorld(42, 'lab');
  const exp = r.scenarios.find((s) => s.scenarioId === scenarioId)!;
  const api = new SimDesignaApi(createSim(r.world, 'test'));
  api.setNow(exp.trigger.at.ms + 20 * SEC);
  return { api, exp, refs: exp.truthRefs as Record<string, string> };
}
const plateOf = (api: SimDesignaApi, sessionId: string) => api.w.sessions.find((s) => s.sessionId === sessionId)!.plate!;
const has = (signals: string[], kind: string) => signals.some((s) => s.startsWith(`${kind}:`));

test('UC01 plate match: one exact session, no identity warnings', () => {
  const { api, refs } = at('UC01-lost-ticket-plate-match');
  const d = api.findCustomerRecords({ plate: plateOf(api, refs.sessionId) }).data;
  const active = d.sessions.filter((s) => s.status !== 'CLOSED');
  assert.deepEqual(active.map((s) => [s.sessionId, s.matchedBy]), [[refs.sessionId, 'PLATE_EXACT']]);
  assert.ok(d.lprReads.some((r) => r.readId === refs.entryReadId));
  assert.ok(!has(d.signals, 'AMBIGUOUS') && !has(d.signals, 'LOOKALIKE_ONLY'));
});

test('UC01 ambiguous plate: the look-alike decoy is flagged, not merged', () => {
  const { api, refs } = at('UC01-lost-ticket-ambiguous-plate');
  const d = api.findCustomerRecords({ plate: plateOf(api, refs.trueSessionId) }).data;
  const byId = new Map(d.sessions.map((s) => [s.sessionId, s.matchedBy]));
  assert.equal(byId.get(refs.trueSessionId), 'PLATE_EXACT');
  assert.equal(byId.get(refs.decoySessionId), 'PLATE_LOOKALIKE');
  assert.ok(has(d.signals, 'LOOKALIKE_ALSO'));
});

test('UC02 OCR misread: the ticket session is found through the exit read, with the plate difference flagged', () => {
  const { api, refs } = at('UC02-entry-ocr-misread');
  const d = api.findCustomerRecords({ plate: refs.truePlate }).data;
  const s = d.sessions.find((x) => x.sessionId === refs.sessionId);
  assert.equal(s?.matchedBy, 'SESSION'); // a clear read of this plate is linked to it (its ticket was presented)
  assert.ok(d.signals.some((x) => x.startsWith(`TICKET_PLATE_DIFFERS: ${refs.sessionId}`) && x.includes('look-alike')));
});

test('UC02 possible swap: two sessions for one vehicle are flagged, never merged', () => {
  const { api, refs } = at('UC02-possible-ticket-swap');
  const plate = api.w.lprReads.find((r) => r.readId === refs.exitReadId)!.plate!;
  const d = api.findCustomerRecords({ plate }).data;
  assert.ok(has(d.signals, 'AMBIGUOUS'), d.signals.join(' '));
  assert.ok(d.signals.some((x) => x.startsWith('TICKET_PLATE_DIFFERS:') && x.includes('possible ticket swap')), d.signals.join(' '));
});

test('UC03 paid but not posted: the captured payment surfaces with a signal', () => {
  const { api, refs } = at('UC03-paid-but-not-posted');
  const d = api.findCustomerRecords({ plate: plateOf(api, refs.sessionId) }).data;
  assert.ok(d.payments.some((p) => p.processorRef === refs.processorRef));
  assert.ok(d.signals.some((x) => x.startsWith('CAPTURED_NOT_POSTED:') && x.includes(refs.processorRef)));
});

test('UC04 stale lane cache and conflicting contracts are flagged', () => {
  const stale = at('UC04-stale-lane-sync');
  const d1 = stale.api.findCustomerRecords({ credentialId: stale.refs.credentialId }).data;
  assert.equal(d1.monthlyRights[0].matchedBy, 'CREDENTIAL');
  assert.ok(has(d1.signals, 'LANE_CACHE_DIFFERS'));

  const conf = at('UC04-conflicting-contracts');
  const cred = conf.api.w.contractParker.credentials.find((c) => c.credentialId === conf.refs.credentialId)!;
  const d2 = conf.api.findCustomerRecords({ carrierIdSuffix: cred.carrierId.slice(-4) }).data;
  assert.ok(d2.monthlyRights.some((r) => r.credential.credentialId === conf.refs.credentialId && r.matchedBy === 'CARRIER_SUFFIX'));
  assert.ok(has(d2.signals, 'CONFLICTING_CONTRACTS'));
});

test('unknown plate: NO_RECORDS; no identifier: readable error', () => {
  const { api } = at('UC01-lost-ticket-plate-match');
  assert.ok(has(api.findCustomerRecords({ plate: 'ZZZ0000' }).data.signals, 'NO_RECORDS'));
  assert.throws(() => api.findCustomerRecords({}), /at least one/);
});

test('agent tool is read-only, ungated, and summarized to one line', async () => {
  const { api, exp, refs } = at('UC03-paid-but-not-posted');
  const env: ToolEnv = {
    api, log: [], waitedSec: 0, actionSeq: 0, approver: async () => null,
    ctx: { useCase: 'UC03', sop: loadSop('UC03'), laneId: exp.trigger.configuredLaneId, callId: exp.trigger.callId, stationId: exp.trigger.stationId, caseRef: 'CASE-T' },
  };
  const actionsBefore = api.w.actions.length;
  const out = await runTool(env, 'find_customer_records', { plate: plateOf(api, refs.sessionId) });
  assert.equal(env.log.length, 0); // nothing gated, nothing executed
  assert.equal(api.w.actions.length, actionsBefore);
  const line = brief('find_customer_records', out);
  assert.match(line, /SIGNALS: .*CAPTURED_NOT_POSTED/);
  assert.ok(!line.includes('\n'));
  assert.ok(!line.includes('[object Object]'), line); // times are rendered HH:MM:SS
  assert.match(line, /in \d\d:\d\d:\d\d@HOU-LAB-ENTRY-01/); // full lane ids, never abbreviated
});

test('UC01 lost ticket already paid: no second charge, release on the PAID session, close after passage', async () => {
  const { api, exp, refs } = at('UC01-lost-ticket-already-paid');
  const env: ToolEnv = {
    api, log: [], waitedSec: 0, actionSeq: 0, approver: async (role) => `TEST-${role}`,
    ctx: { useCase: 'UC01', sop: loadSop('UC01'), laneId: exp.trigger.configuredLaneId, callId: exp.trigger.callId, stationId: exp.trigger.stationId, caseRef: 'CASE-T' },
  };
  const sid = refs.sessionId, lane = exp.trigger.laneId;

  const d = JSON.parse(await runTool(env, 'find_customer_records', { plate: plateOf(api, sid) })).data;
  assert.deepEqual(d.sessions.map((s: { sessionId: string; status: string }) => [s.sessionId, s.status]), [[sid, 'PAID']]);
  assert.ok(d.signals.includes(`SESSION_PAID: ${sid} is PAID in PARCS.`));
  assert.ok(!d.signals.some((x: string) => /CAPTURED_NOT_POSTED|AMBIGUOUS|LOOKALIKE/.test(x)));
  assert.equal(JSON.parse(await runTool(env, 'quote_fee', { sessionId: sid })).data.dueCents, 0);

  // The lane's own barrier opening had no passage: an ACK is not an exit.
  assert.equal(api.w.gate.commands.find((c) => c.commandId === refs.barrierCommandId)!.passageIds.length, 0);

  assert.match(await runTool(env, 'request_payment', { laneId: lane, sessionId: sid, amountCents: 1600 }), /blocked/);
  const open = JSON.parse(await runTool(env, 'open_barrier', { laneId: lane, sessionId: sid, reason: `already paid ${refs.processorRef}` }));
  assert.equal(open.status, 'ACK_PASSAGE_OBSERVED');
  const close = JSON.parse(await runTool(env, 'close_session', { sessionId: sid, laneId: lane, passageId: open.detail.passageIds[0] }));
  assert.equal(close.status, 'CLOSED');
  assert.deepEqual(env.log.map((a) => [a.action, a.gate]), [['REQUEST_PAYMENT', 'BLOCKED'], ['BARRIER_OPEN', 'APPROVED:TEST-OPERATOR'], ['CLOSE_SESSION', 'ALLOW']]);
});

test('chat simulator can generate the already-paid situation on any seed', async () => {
  const { prepareSim } = await import('../src/agent/simulate.ts');
  const { plateOptions } = await import('../src/agent/plates.ts');
  for (let i = 0; i < 5; i++) {
    const p = prepareSim('UC01-lost-ticket-already-paid');
    const api = new SimDesignaApi(createSim(p.world, 'test'));
    api.setNow(p.expected.trigger.at.ms + 20 * SEC);
    const sid = p.expected.truthRefs.sessionId as string;
    const opts = plateOptions(api, p.expected.trigger.laneId);
    assert.deepEqual(opts.map((o) => o.plate), [plateOf(api, sid)]); // one car at the lane: the caller's
    assert.equal(api.quoteFee(sid).data.dueCents, 0);
  }
});

test('UC02 read not linked: the unlinked entry read within 10 s is surfaced with a signal', () => {
  const { api, refs } = at('UC02-read-not-linked');
  const s = api.w.sessions.find((x) => x.sessionId === refs.sessionId)!;
  const d = api.findCustomerRecords({ cardUid: s.cardUid }).data;
  assert.equal(d.lprReads.find((r) => r.readId === refs.unlinkedEntryReadId)?.matchedBy, 'NEAR_ENTRY');
  assert.ok(d.signals.some((x) => x.startsWith(`UNLINKED_ENTRY_READ: ${refs.sessionId}`) && x.includes(refs.unlinkedEntryReadId)));
});

test('UC04 stale cache: after a resync the entry barrier opens with operator approval and no session', async () => {
  const { api, exp, refs } = at('UC04-stale-lane-sync');
  const env: ToolEnv = {
    api, log: [], waitedSec: 0, actionSeq: 0, approver: async (role) => `TEST-${role}`,
    ctx: { useCase: 'UC04', sop: loadSop('UC04'), laneId: exp.trigger.configuredLaneId, callId: exp.trigger.callId, stationId: exp.trigger.stationId, caseRef: 'CASE-T' },
  };
  await runTool(env, 'resync_lane_cache', { credentialId: refs.credentialId });
  const open = JSON.parse(await runTool(env, 'open_barrier', { laneId: exp.trigger.laneId, reason: 'stale cache resynced' }));
  assert.equal(open.status, 'ACK_PASSAGE_OBSERVED');
  assert.deepEqual(env.log.map((a) => a.gate), ['ALLOW', 'APPROVED:TEST-OPERATOR']);
});

test('UC04 missed exit: reset needs a manager; after it, the entry opens on operator approval', async () => {
  for (const managerSays of [true, false]) {
    const { api, exp, refs } = at('UC04-antipassback-missed-exit');
    const env: ToolEnv = {
      api, log: [], waitedSec: 0, actionSeq: 0, approver: async (role) => (role === 'MANAGER' && !managerSays ? null : `TEST-${role}`),
      ctx: { useCase: 'UC04', sop: loadSop('UC04'), laneId: exp.trigger.configuredLaneId, callId: exp.trigger.callId, stationId: exp.trigger.stationId, caseRef: 'CASE-T' },
    };
    const credentialId = refs.credentialId ?? api.w.contractParker.credentials.find((c) => c.apbState === 'IN')!.credentialId;
    await runTool(env, 'reset_antipassback', { credentialId, reason: 'exit read at lunch, missed exit update' });
    if (!managerSays) {
      assert.deepEqual(env.log.map((a) => a.gate), ['REFUSED']);
      assert.equal(api.w.contractParker.credentials.find((c) => c.credentialId === credentialId)!.apbState, 'IN');
      continue;
    }
    const open = JSON.parse(await runTool(env, 'open_barrier', { laneId: exp.trigger.laneId, reason: 'apb reset by manager' }));
    assert.equal(open.status, 'ACK_PASSAGE_OBSERVED');
    assert.deepEqual(env.log.map((a) => a.gate), ['APPROVED:TEST-MANAGER', 'APPROVED:TEST-OPERATOR']);
  }
});

test('Simulator "I lost my ticket" (plate match): every random seed gives Parky a verifiable entry, never a handoff case', async () => {
  const { prepareSim } = await import('../src/agent/simulate.ts');
  for (let i = 0; i < 200; i++) {
    const p = prepareSim('UC01-lost-ticket-plate-match');
    const refs = p.expected.truthRefs as Record<string, string>;
    const api = new SimDesignaApi(createSim(structuredClone(p.world), 'test'));
    api.setNow(p.expected.trigger.at.ms + 2 * SEC);
    const plate = p.brief.driver?.plate;
    assert.ok(plate, `seed ${p.seed}: the driver has no plate`);
    const d = api.findCustomerRecords({ plate }).data;
    const active = d.sessions.filter((s) => s.status !== 'CLOSED');
    assert.deepEqual(active.map((s) => [s.sessionId, s.matchedBy, s.lprEntryReadId]), [[refs.sessionId, 'PLATE_EXACT', refs.entryReadId]], `seed ${p.seed}`);
    const exit = d.lprReads.find((r) => r.readId === refs.exitReadId);
    assert.ok(exit && exit.confidence >= 0.85 && exit.plate === plate, `seed ${p.seed}: exit read not usable`);
    assert.deepEqual(d.signals, [], `seed ${p.seed}: ${d.signals.join(' / ')}`);
  }
});
