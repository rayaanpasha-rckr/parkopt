// Human handoff policy and the safety gate's lane/barrier rules (no LLM: a local mock answers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { SimDesignaApi } from '../src/api/designa-api.ts';
import { createSim } from '../src/core/sim.ts';
import { SEC } from '../src/core/clock.ts';
import { generateWorld } from '../src/seed/generate.ts';
import { AgentCase, loadSop } from '../src/agent/orchestrator.ts';
import { gate, type CaseContext } from '../src/agent/guard.ts';
import { asksForPerson } from '../src/agent/handoff.ts';
import type { LlmConfig } from '../src/agent/llm.ts';

async function mockOpenAi(replies: unknown[]) {
  const seen: string[] = [];
  const server = http.createServer(async (req, res) => {
    let s = '';
    for await (const c of req) s += c;
    seen.push(JSON.parse(s).messages[1].content);
    const next = replies[seen.length - 1] ?? { why: 'idle', do: [] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: 'mock', choices: [{ message: { content: JSON.stringify(next) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const cfg: LlmConfig = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: undefined, model: 'mock', reasoning: 'low', local: true };
  return { cfg, seen, close: () => server.close() };
}

function at(scenarioId: string) {
  const r = generateWorld(42, 'lab');
  const exp = r.scenarios.find((s) => s.scenarioId === scenarioId)!;
  const api = new SimDesignaApi(createSim(r.world, 'test'));
  const call = api.w.calls.find((c) => c.callId === exp.trigger.callId)!;
  api.setNow(call.startedAt.ms + 20 * SEC);
  return { api, exp, call };
}

const resolved = { classification: 'X', summary: 's', evidenceIds: [], escalated: false, customerReply: 'All set.', outcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' } };
const handedOff = { classification: 'X', summary: 's', evidenceIds: [], escalated: true, customerReply: 'Help is coming.', outcomes: { customer: 'HANDED_OFF', physical: 'PENDING', financial: 'PENDING_REVIEW', session: 'OPEN_PENDING' } };

test('asksForPerson: real requests, not lane-screen text', () => {
  for (const t of ["I don't want to talk to a computer. Get me a real person, now.", 'Can I speak to a manager?', "I want to talk to whoever's in charge.", 'put me through to someone']) {
    assert.ok(asksForPerson(t), t);
  }
  for (const t of ["The screen just says 'see attendant'.", 'My card got declined.', 'I lost my ticket, can you help?']) {
    assert.ok(!asksForPerson(t), t);
  }
});

test('caller asks for a person: commands are not run, RESOLVED is refused, code hands off', async () => {
  const { api, exp, call } = at('UC05-caller-wants-human');
  const mock = await mockOpenAi([
    { why: 'x', do: [{ a: 'set_workflow', p: { uc: 'UC05', reason: 'x' } }, { a: 'open_barrier', p: { laneId: exp.trigger.laneId, sessionId: exp.truthRefs.sessionId, reason: 'x' } }] },
    { why: 'x', do: [{ a: 'submit_resolution', p: resolved }] },
    { why: 'x', do: [{ a: 'submit_resolution', p: resolved }] },
  ]);
  const agent = new AgentCase(api, { callId: call.callId, caseRef: 'CASE-T', approver: async () => 'T', cfg: mock.cfg });
  await agent.start();
  mock.close();
  assert.match(mock.seen[1], /NOT RUN: handoff required \(the caller asked for a person\)/);
  assert.match(mock.seen[1], /HANDOFF REQUIRED/);
  assert.match(mock.seen[2], /submit_resolution\(customer=RESOLVED\) => REJECTED/);
  assert.ok(!agent.log.some((e) => e.action === 'BARRIER_OPEN'));
  assert.equal(agent.resolution?.outcomes.customer, 'HANDED_OFF'); // refused twice -> code handed off
  assert.equal(agent.resolution?.classification, 'AUTO_HANDOFF');
  assert.ok(agent.log.some((e) => e.action === 'PAGE_STAFF' && e.executed));
});

test('HANDED_OFF without a page is refused; with a page it is accepted', async () => {
  const { api, call } = at('UC05-caller-wants-human');
  const mock = await mockOpenAi([
    { why: 'x', do: [{ a: 'set_workflow', p: { uc: 'UC05', reason: 'x' } }, { a: 'submit_resolution', p: handedOff }] },
    { why: 'x', do: [{ a: 'page_staff', p: { role: 'MANAGER_PRIMARY', message: 'Caller wants a person at the exit' } }, { a: 'submit_resolution', p: handedOff }] },
  ]);
  const agent = new AgentCase(api, { callId: call.callId, caseRef: 'CASE-T', approver: async () => 'T', cfg: mock.cfg });
  await agent.start();
  mock.close();
  assert.match(mock.seen[1], /no staff page was sent/);
  assert.equal(agent.resolution?.classification, 'X');
  assert.equal(agent.resolution?.outcomes.customer, 'HANDED_OFF');
});

test('declined payment at the reader: no retry, handoff required', async () => {
  const { api, exp, call } = at('UC03-card-declined');
  const sid = exp.truthRefs.sessionId as string;
  const pay = { a: 'request_payment', p: { laneId: exp.trigger.laneId, sessionId: sid, amountCents: api.quoteFee(sid).data.dueCents } };
  const mock = await mockOpenAi([
    { why: 'x', do: [{ a: 'set_workflow', p: { uc: 'UC03', reason: 'x' } }, pay] },
    { why: 'x', do: [pay] },
  ]);
  const agent = new AgentCase(api, { callId: call.callId, caseRef: 'CASE-T', approver: async () => 'T', cfg: mock.cfg, cardReader: async () => 'DECLINE' });
  await agent.start();
  mock.close();
  assert.match(mock.seen[1], /HANDOFF REQUIRED: the payment you requested did not go through/);
  assert.match(mock.seen[2], /NOT RUN: handoff required/);
  assert.equal(agent.log.filter((e) => e.action === 'REQUEST_PAYMENT' && e.executed).length, 1);
  assert.equal(agent.resolution?.outcomes.customer, 'HANDED_OFF'); // the model went idle: code handed off
});

test('RESOLVED while the customer is still at the barrier is refused', async () => {
  const { api, call } = at('UC03-card-declined');
  const mock = await mockOpenAi([{ why: 'x', do: [{ a: 'set_workflow', p: { uc: 'UC03', reason: 'x' } }, { a: 'submit_resolution', p: resolved }] }]);
  const agent = new AgentCase(api, { callId: call.callId, caseRef: 'CASE-T', approver: async () => 'T', cfg: mock.cfg });
  await agent.start();
  mock.close();
  assert.match(mock.seen[1], /RESOLVED needs the customer through the barrier/);
});

const ctxFor = (laneId: string, uc: string): CaseContext => ({ useCase: uc, sop: loadSop(uc), laneId, callId: 'C', stationId: 'S', caseRef: 'R' });

test('gate: an unpaid exit needs a manager in any workflow', () => {
  const { api, exp } = at('UC03-card-declined');
  const args = { laneId: exp.trigger.laneId, sessionId: exp.truthRefs.sessionId, reason: 'x' };
  assert.equal(gate(api, ctxFor(exp.trigger.laneId, 'UC03'), 'BARRIER_OPEN', args).decision, 'BLOCK');
  assert.deepEqual(gate(api, ctxFor(exp.trigger.laneId, 'UC04'), 'BARRIER_OPEN', args), { decision: 'NEEDS_APPROVAL', approval: 'MANAGER' });
});

test('gate: an expired monthly card only gets in on a manager decision; a stale-cache valid one with operator approval', () => {
  const expired = at('UC04-contract-expired');
  const lane1 = expired.exp.trigger.laneId;
  assert.deepEqual(gate(expired.api, ctxFor(lane1, 'UC04'), 'BARRIER_OPEN', { laneId: lane1, reason: 'x' }), { decision: 'NEEDS_APPROVAL', approval: 'MANAGER' });
  const stale = at('UC04-stale-lane-sync');
  const lane2 = stale.exp.trigger.laneId;
  assert.deepEqual(gate(stale.api, ctxFor(lane2, 'UC04'), 'BARRIER_OPEN', { laneId: lane2, reason: 'x' }), { decision: 'NEEDS_APPROVAL', approval: 'OPERATOR' });
});

test('gate: no barrier command on a lane with no vehicle (station mapped to the wrong lane)', () => {
  const { api, exp } = at('UC05-station-mapped-to-wrong-lane');
  const lane = exp.trigger.configuredLaneId;
  assert.equal(gate(api, ctxFor(lane, 'UC05'), 'BARRIER_OPEN', { laneId: lane, reason: 'x' }).decision, 'BLOCK');
});

const caseAction = (scenarioId: string, uc: string, action: string, target: (t: Record<string, unknown>) => unknown) => {
  const { api, exp } = at(scenarioId);
  return gate(api, ctxFor(exp.trigger.laneId, uc), action, { target: target(exp.truthRefs) });
};

test('gate: identity changes run with operator approval only when the plate evidence is certain', () => {
  assert.deepEqual(caseAction('UC01-lost-ticket-plate-match', 'UC01', 'RESTORE_SESSION', (t) => t.sessionId), { decision: 'NEEDS_APPROVAL', approval: 'OPERATOR' });
  assert.deepEqual(caseAction('UC01-lost-ticket-ambiguous-plate', 'UC01', 'RESTORE_SESSION', (t) => t.decoySessionId), { decision: 'NEEDS_APPROVAL', approval: 'MANAGER' });
  assert.deepEqual(caseAction('UC01-lost-ticket-ambiguous-plate', 'UC01', 'RESTORE_SESSION', (t) => t.trueSessionId), { decision: 'NEEDS_APPROVAL', approval: 'MANAGER' });
  assert.deepEqual(caseAction('UC01-lost-ticket-no-verified-entry', 'UC01', 'RESTORE_SESSION', (t) => t.actualSessionId), { decision: 'NEEDS_APPROVAL', approval: 'MANAGER' });
  assert.deepEqual(caseAction('UC02-entry-ocr-misread', 'UC02', 'CORRECT_SESSION_PLATE', (t) => t.sessionId), { decision: 'NEEDS_APPROVAL', approval: 'OPERATOR' });
  assert.deepEqual(caseAction('UC02-read-not-linked', 'UC02', 'LINK_LPR_READ', (t) => t.sessionId), { decision: 'NEEDS_APPROVAL', approval: 'OPERATOR' });
  assert.deepEqual(caseAction('UC02-possible-ticket-swap', 'UC02', 'CORRECT_SESSION_PLATE', (t) => t.presentedSessionId), { decision: 'NEEDS_APPROVAL', approval: 'MANAGER' });
});

test('gate: possible ticket swap is never released, even on a paid presented ticket', () => {
  const { api, exp } = at('UC02-possible-ticket-swap');
  const sid = exp.truthRefs.presentedSessionId as string;
  api.w.sessions.find((s) => s.sessionId === sid)!.status = 'PAID';
  const g = gate(api, ctxFor(exp.trigger.laneId, 'UC02'), 'BARRIER_OPEN', { laneId: exp.trigger.laneId, sessionId: sid, reason: 'x' });
  assert.equal(g.decision, 'BLOCK');
  assert.match((g as { reason: string }).reason, /Possible ticket swap/);
});

test('gate: payments are exactly the amount due, on the case lane, once per stay', () => {
  const { api, exp } = at('UC03-card-declined');
  const sid = exp.truthRefs.sessionId as string, lane = exp.trigger.laneId;
  const ctx = ctxFor(lane, 'UC03');
  const due = api.quoteFee(sid).data.dueCents;
  assert.equal(gate(api, ctx, 'REQUEST_PAYMENT', { laneId: lane, sessionId: sid, amountCents: due }).decision, 'ALLOW');
  assert.equal(gate(api, ctx, 'REQUEST_PAYMENT', { laneId: lane, sessionId: sid, amountCents: due - 100 }).decision, 'BLOCK');
  const dup = at('UC03-duplicate-charge');
  const dsid = dup.exp.truthRefs.sessionId as string;
  dup.api.w.sessions.find((s) => s.sessionId === dsid)!.status = 'PAID'; // first capture already linked
  assert.equal(gate(dup.api, ctxFor(dup.exp.trigger.laneId, 'UC03'), 'LINK_PAYMENT_TO_SESSION', { processorRef: dup.exp.truthRefs.duplicateProcessorRef, sessionId: dsid }).decision, 'BLOCK');
});
