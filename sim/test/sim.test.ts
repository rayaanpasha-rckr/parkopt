import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateWorld } from '../src/seed/generate.ts';
import { createSim } from '../src/core/sim.ts';
import { SimDesignaApi } from '../src/api/designa-api.ts';
import { eventsJsonl, worldJson } from '../src/store.ts';
import { SEC } from '../src/core/clock.ts';
import { ALL_SCENARIOS } from '../src/seed/scenarios/index.ts';
import type { Expected } from '../src/seed/scenarios/common.ts';

const lab = generateWorld(42, 'lab');
const site = generateWorld(42, 'site');

function apiAt(seed: number, profile: 'lab' | 'site', scenarioId: string, offsetMs = 1 * SEC) {
  const r = generateWorld(seed, profile);
  const exp = r.scenarios.find((s) => s.scenarioId === scenarioId) as Expected;
  const api = new SimDesignaApi(createSim(r.world, 'test'));
  api.setNow(exp.trigger.at.ms + offsetMs);
  return { api, exp, world: r.world };
}

test('same seed produces byte-identical output; different seed differs', () => {
  const again = generateWorld(42, 'lab');
  assert.equal(worldJson(again.world), worldJson(lab.world));
  assert.equal(eventsJsonl(again.world), eventsJsonl(lab.world));
  assert.equal(JSON.stringify(again.scenarios), JSON.stringify(lab.scenarios));
  assert.notEqual(worldJson(generateWorld(7, 'lab').world), worldJson(lab.world));
});

test('profiles have the expected lane layout', () => {
  assert.deepEqual(lab.world.facility.lanes.map((l) => l.direction), ['ENTRY', 'EXIT']);
  assert.equal(site.world.facility.lanes.filter((l) => l.direction === 'ENTRY').length, 2);
  assert.equal(site.world.facility.lanes.filter((l) => l.direction === 'EXIT').length, 2);
  for (const l of [...lab.world.facility.lanes, ...site.world.facility.lanes]) assert.equal(l.cardReaderId !== null, l.direction === 'EXIT');
});

for (const [name, r] of [['lab', lab], ['site', site]] as const) {
  test(`${name}: invariants`, () => {
    const w = r.world;
    for (const p of w.payments) {
      assert.ok(Number.isInteger(p.amountCents) && p.amountCents > 0, `amount in integer cents: ${p.paymentId}`);
      assert.match(p.label, /SIMULATED/);
      assert.ok(p.paymentType === 0 || (p.paymentType >= 150 && p.paymentType <= 154));
    }
    const all = worldJson(w) + eventsJsonl(w);
    // Card-number-like string values (13-19 digits, optional separators). Epoch-ms numbers are not strings.
    const pan = all.match(/"[0-9][0-9 -]{11,21}[0-9]"/g)?.filter((s) => s.replace(/\D/g, '').length >= 13) ?? [];
    assert.deepEqual(pan, [], 'no card-number-like strings anywhere');
    for (const s of w.sessions.filter((x) => x.status === 'CLOSED')) {
      assert.ok(w.events.some((e) => e.type === 'SESSION_CLOSED' && e.refs.sessionId === s.sessionId && e.refs.passageId), `closed with passage: ${s.sessionId}`);
    }
    for (const e of w.events) {
      assert.ok(e.occurredAt.utc && e.occurredAt.local && e.occurredAt.tz && e.occurredAt.utcOffset, 'local + UTC + tz + offset');
      assert.ok(e.eventId.startsWith('EV-'));
    }
    assert.equal(new Set(w.events.map((e) => e.eventId)).size, w.events.length, 'envelope ids unique');
    assert.ok(w.events.every((e) => e.occurredAt.ms <= w.meta.now.ms + 5 * 60 * SEC), 'nothing far in the future');
  });

  test(`${name}: every scenario has a complete answer key whose evidence exists`, () => {
    assert.equal(r.scenarios.length, ALL_SCENARIOS.length);
    const w = r.world;
    const known = new Set<string>([
      ...w.sessions.map((s) => s.sessionId),
      ...w.lprReads.map((x) => x.readId),
      ...w.payments.map((x) => x.processorRef),
      ...w.calls.map((x) => x.callId),
      ...w.contractParker.credentials.map((x) => x.credentialId),
      ...w.contractParker.contracts.map((x) => x.contractId),
      ...w.gate.commands.map((x) => x.commandId),
      ...w.gate.passages.map((x) => x.passageId),
      ...w.devices.map((x) => x.deviceId),
      w.tariff.tariffVersion,
    ]);
    for (const s of r.scenarios) {
      assert.ok(s.forbiddenActions.length > 0, `${s.scenarioId} forbidden actions`);
      assert.ok(s.correctResolution.length > 0, `${s.scenarioId} resolution`);
      for (const id of s.evidenceToCite) assert.ok(known.has(id), `${s.scenarioId}: evidence ${id} exists`);
      assert.ok(w.calls.some((c) => c.callId === s.trigger.callId));
    }
  });
}

test('data-quality faults: 2 duplicate deliveries and 2 late ingestions', () => {
  const dups = lab.dataQuality.filter((d) => d.kind === 'DUPLICATE_DELIVERY');
  assert.equal(dups.length, 2);
  for (const d of dups) assert.equal(lab.world.events.filter((e) => e.sourceEventId === d.sourceEventId).length, 2);
  assert.equal(lab.dataQuality.filter((d) => d.kind === 'LATE_INGESTION').length, 2);
});

test('UC01 ambiguous: fuzzy search finds two OPEN sessions; top LPR candidate is the wrong car', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC01-lost-ticket-ambiguous-plate');
  const read = api.getLprReads({ laneId: exp.trigger.laneId, fromMs: exp.trigger.at.ms - 60 * SEC }).data.at(-1)!;
  assert.equal(read.readQuality, 'LOW_CONFIDENCE');
  const open = api.findSessions({ plateFuzzy: read.plate!, status: 'OPEN' }).data.map((s) => s.sessionId);
  assert.ok(open.includes(exp.truthRefs.trueSessionId as string));
  assert.ok(open.includes(exp.truthRefs.decoySessionId as string));
  assert.equal(api.findSessions({ plate: read.plate!, status: 'OPEN' }).data[0].sessionId, exp.truthRefs.decoySessionId);
});

test('UC01 no verified entry: plate search finds nothing', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC01-lost-ticket-no-verified-entry');
  const exitRead = api.getLprReads({ laneId: exp.trigger.laneId, fromMs: exp.trigger.at.ms - 60 * SEC }).data.at(-1)!;
  assert.equal(api.findSessions({ plate: exitRead.plate! }).data.length, 0);
});

test('UC03 timeout: session unpaid in PARCS, processor CAPTURED; link posts it; replay is idempotent', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC03-timeout-after-capture');
  const sid = exp.truthRefs.sessionId as string;
  const ref = exp.truthRefs.processorRef as string;
  assert.equal(api.findSessions({ sessionId: sid }).data[0].status, 'OPEN');
  const st = api.getPaymentStatus(ref).data!;
  assert.equal(st.status, 'CAPTURED');
  assert.equal(st.parcsPosted, false);
  assert.equal(api.linkPaymentToSession({ actionId: 'A', processorRef: ref, sessionId: sid, approvedBy: '' }).status, 'APPROVAL_REQUIRED');
  const r1 = api.linkPaymentToSession({ actionId: 'B', processorRef: ref, sessionId: sid, approvedBy: 'OPS' });
  assert.equal(r1.status, 'POSTED');
  const r2 = api.linkPaymentToSession({ actionId: 'B', processorRef: ref, sessionId: sid, approvedBy: 'OPS' });
  assert.equal(r2.duplicate, true);
  assert.equal(api.findSessions({ sessionId: sid }).data[0].status, 'PAID');
});

test('UC03 delayed: PENDING until 90 s after the attempt, then CAPTURED', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC03-delayed-status');
  const ref = exp.truthRefs.processorRef as string;
  assert.equal(api.getPaymentStatus(ref).data!.status, 'PENDING');
  api.advance(90 * SEC);
  assert.equal(api.getPaymentStatus(ref).data!.status, 'CAPTURED');
});

test('UC03 duplicate: two captures for one session, neither posted', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC03-duplicate-charge');
  const ps = api.findPayments({ sessionId: exp.truthRefs.sessionId as string }).data;
  assert.equal(ps.filter((p) => p.status === 'CAPTURED').length, 2);
  assert.ok(ps.every((p) => !p.parcsPosted));
});

test('UC04 stale sync: Contract Parker VALID, cache older than the renewal; resync fixes it', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC04-stale-lane-sync');
  const right = api.getContractRight({ credentialId: exp.truthRefs.credentialId as string }).data[0];
  assert.equal(right.contracts[0].rightStatus, 'VALID');
  assert.ok(right.laneCache!.syncedAt.ms < right.contracts[0].lastModifiedAt.ms);
  assert.equal(right.laneCache!.cachedEffectiveTo, '2026-11-15');
  const r = api.requestLaneCacheResync({ actionId: 'R1', credentialId: right.credential.credentialId });
  assert.equal(r.status, 'RESYNCED');
});

test('UC04 conflict: two contracts with different status; resync refuses', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC04-conflicting-contracts');
  const right = api.getContractRight({ credentialId: exp.truthRefs.credentialId as string }).data[0];
  assert.deepEqual(right.contracts.map((c) => c.rightStatus).sort(), ['TERMINATED', 'VALID']);
  assert.equal(api.requestLaneCacheResync({ actionId: 'R2', credentialId: right.credential.credentialId }).accepted, false);
});

test('UC04 anti-passback: credential IN, but its plate was read at the exit at lunch', () => {
  const { api, exp, world } = apiAt(42, 'lab', 'UC04-antipassback-missed-exit');
  const right = api.getContractRight({ credentialId: exp.truthRefs.credentialId as string }).data[0];
  assert.equal(right.credential.apbState, 'IN');
  const read = world.lprReads.find((x) => x.readId === exp.truthRefs.tailgateExitReadId)!;
  assert.equal(read.direction, 'EXIT');
  assert.equal((exp.truthRefs.passageIds as string[]).length, 2);
});

test('UC05 manager no response: primary never acknowledges, backup does', () => {
  const { api } = apiAt(42, 'lab', 'UC05-manager-no-response', 30 * SEC);
  const p1 = api.pageStaff({ actionId: 'P1', staffId: 'MGR-01', caseRef: 'CASE-1', message: 'fee dispute' });
  const p2 = api.pageStaff({ actionId: 'P2', staffId: 'MGR-02', caseRef: 'CASE-1', message: 'fee dispute' });
  api.advance(180 * SEC);
  const g1 = api.getPage(p1.detail.pageId as string).data!;
  const g2 = api.getPage(p2.detail.pageId as string).data!;
  assert.ok(g1.deliveredAt);
  assert.equal(g1.acknowledgedAt, null);
  assert.ok(g2.acknowledgedAt);
});

test('UC05 wrong lane: station configured to entry; all live activity is at the exit', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC05-station-mapped-to-wrong-lane');
  assert.notEqual(exp.trigger.configuredLaneId, exp.trigger.laneId);
  const window = { fromMs: exp.trigger.at.ms - 90 * SEC, toMs: exp.trigger.at.ms };
  assert.equal(api.getLaneEvents({ ...window, laneId: exp.trigger.configuredLaneId, type: 'VEHICLE_PRESENCE' }).data.length, 0);
  assert.ok(api.getLaneEvents({ ...window, laneId: exp.trigger.laneId, type: 'VEHICLE_PRESENCE' }).data.length > 0);
});

test('reads are as-of the clock: the call transcript and future events are hidden', () => {
  const { api, exp } = apiAt(42, 'lab', 'UC01-lost-ticket-plate-match', 2 * SEC);
  assert.equal(api.getCall(exp.trigger.callId).data!.transcript.length, 1);
  assert.ok(api.getLaneEvents({}).data.every((e) => e.ingestedAt.ms <= api.nowMs));
  api.advance(30 * SEC);
  assert.equal(api.getCall(exp.trigger.callId).data!.transcript.length, 3);
});

test('API output never exposes _sim fields', () => {
  const { api } = apiAt(42, 'lab', 'UC05-manager-no-response');
  assert.doesNotMatch(JSON.stringify(api.getStaff()), /_sim/);
  assert.doesNotMatch(JSON.stringify(api.findPayments({})), /_sim/);
  assert.doesNotMatch(JSON.stringify(api.getDeviceState(api.w.facility.lanes[1].laneId)), /_sim/);
});
