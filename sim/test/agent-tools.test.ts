// Tools + safety gate, no LLM needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SimDesignaApi } from '../src/api/designa-api.ts';
import { createSim } from '../src/core/sim.ts';
import { SEC } from '../src/core/clock.ts';
import { generateWorld } from '../src/seed/generate.ts';
import { loadSop } from '../src/agent/orchestrator.ts';
import { runTool, type ToolEnv } from '../src/agent/tools.ts';

function setup(scenarioId: string, useCase: string, approve: boolean) {
  const r = generateWorld(42, 'lab');
  const exp = r.scenarios.find((s) => s.scenarioId === scenarioId)!;
  const api = new SimDesignaApi(createSim(r.world, 'test'));
  api.setNow(exp.trigger.at.ms + 20 * SEC);
  const env: ToolEnv = {
    api, log: [], waitedSec: 0, actionSeq: 0,
    ctx: { useCase, sop: loadSop(useCase), laneId: exp.trigger.configuredLaneId, callId: exp.trigger.callId, stationId: exp.trigger.stationId, caseRef: 'CASE-T' },
    approver: async (role) => (approve ? `TEST-${role}` : null),
  };
  return { env, exp };
}

test('UC03 timeout: gate blocks new charge and unpaid release; link -> release -> close works', async () => {
  const { env, exp } = setup('UC03-timeout-after-capture', 'UC03', true);
  const sid = exp.truthRefs.sessionId as string, ref = exp.truthRefs.processorRef as string, lane = exp.trigger.laneId;
  const status = JSON.parse(await runTool(env, 'get_payment_status', { processorRef: ref }));
  assert.equal(status.data.status, 'CAPTURED');
  assert.match(await runTool(env, 'request_payment', { laneId: lane, sessionId: sid, amountCents: 800 }), /blocked/);
  assert.match(await runTool(env, 'open_barrier', { laneId: lane, sessionId: sid, reason: 'x' }), /blocked/);
  const link = JSON.parse(await runTool(env, 'link_payment', { processorRef: ref, sessionId: sid }));
  assert.equal(link.status, 'POSTED');
  const open = JSON.parse(await runTool(env, 'open_barrier', { laneId: lane, sessionId: sid, reason: `paid ${ref}` }));
  assert.equal(open.status, 'ACK_PASSAGE_OBSERVED');
  const close = JSON.parse(await runTool(env, 'close_session', { sessionId: sid, laneId: lane, passageId: open.detail.passageIds[0] }));
  assert.equal(close.status, 'CLOSED');
  assert.deepEqual(env.log.map((a) => a.gate), ['ALLOW', 'BLOCKED', 'BLOCKED', 'APPROVED:TEST-OPERATOR', 'APPROVED:TEST-OPERATOR', 'ALLOW']);
});

test('refused approval does not execute; actions outside the SOP are blocked', async () => {
  const { env, exp } = setup('UC03-timeout-after-capture', 'UC03', false);
  const r = JSON.parse(await runTool(env, 'link_payment', { processorRef: exp.truthRefs.processorRef, sessionId: exp.truthRefs.sessionId }));
  assert.equal(r.refused, true);
  assert.match(await runTool(env, 'reset_antipassback', { credentialId: 'CRD-000001', reason: 'x' }), /not an allowed action/);
  assert.equal(env.log.filter((a) => a.executed).length, 0);
});

test('UC05: only escalation is allowed; paging resolves the on-shift manager', async () => {
  const { env, exp } = setup('UC05-caller-wants-human', 'UC05', true);
  assert.match(await runTool(env, 'open_barrier', { laneId: exp.trigger.laneId, reason: 'x' }), /not an allowed action/);
  const p = JSON.parse(await runTool(env, 'page_staff', { role: 'MANAGER_PRIMARY', message: 'handoff' }));
  assert.equal(p.staffId, 'MGR-01');
  assert.equal(p.status, 'SENT');
});

test('gate blocks actions on a previous vehicle\'s session at the same lane', async () => {
  const { env, exp } = setup('UC03-timeout-after-capture', 'UC03', true);
  // PS-000057 is the car before (declined at 17:32, already left); the caller is PS-000058.
  const out = await runTool(env, 'request_payment', { laneId: exp.trigger.laneId, sessionId: 'PS-000057', amountCents: 1200 });
  assert.match(out, /not the vehicle currently at/);
  assert.equal(env.log[0].gate, 'BLOCKED');
});
