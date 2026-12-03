// Agent action loop + plate trigger, against a local mock of the OpenAI chat-completions endpoint (no key needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { SimDesignaApi } from '../src/api/designa-api.ts';
import { createSim } from '../src/core/sim.ts';
import { SEC } from '../src/core/clock.ts';
import { generateWorld } from '../src/seed/generate.ts';
import { AgentCase, type AgentEvent } from '../src/agent/orchestrator.ts';
import { confirmPlate, plateLine, plateOptions } from '../src/agent/plates.ts';
import type { LlmConfig } from '../src/agent/llm.ts';

type Reply = (user: string) => unknown;

/** Mock OpenAI: each request gets the next scripted reply (a function of the user message). */
async function mockOpenAi(replies: Reply[]) {
  const seen: { system: string; user: string; body: Record<string, unknown> }[] = [];
  const server = http.createServer(async (req, res) => {
    let s = '';
    for await (const c of req) s += c;
    const body = JSON.parse(s);
    const user = body.messages[1].content as string;
    seen.push({ system: body.messages[0].content, user, body });
    const next = replies[seen.length - 1];
    const content = next ? (typeof next === 'function' ? next(user) : next) : { why: 'done', do: [] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: 'mock', choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: seen.length > 1 ? 80 : 0 } },
    }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const cfg: LlmConfig = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: undefined, model: 'gpt-4.1-mini', reasoning: 'low', local: true };
  return { cfg, seen, close: () => server.close() };
}

function world(scenarioId: string) {
  const r = generateWorld(42, 'lab');
  const exp = r.scenarios.find((s) => s.scenarioId === scenarioId)!;
  const api = new SimDesignaApi(createSim(r.world, 'test'));
  return { api, exp };
}

test('plate trigger: multiple vehicles at the lane become options; the choice is classified', () => {
  const { api, exp } = world('UC01-lost-ticket-no-verified-entry');
  api.setNow(exp.trigger.at.ms + 2 * SEC);
  const opts = plateOptions(api, exp.trigger.configuredLaneId);
  assert.deepEqual(opts.map((o) => o.plate), ['TDL6454', 'WAK9471']);
  assert.equal(confirmPlate(opts, 'tdl 6454').status, 'CONFIRMED');
  assert.equal(confirmPlate(opts, 'ABC123').status, 'TYPED');
  assert.equal(confirmPlate(opts, null).status, 'UNSURE');
  assert.match(plateLine(confirmPlate(opts, 'TDL6454')), new RegExp(`CONFIRMED their plate: TDL6454 ${exp.truthRefs.exitReadId}`));
});

test('plate trigger: a low-confidence read offers its OCR candidates', () => {
  const { api, exp } = world('UC01-lost-ticket-ambiguous-plate');
  api.setNow(exp.trigger.at.ms + 2 * SEC);
  // The caller's low-confidence read comes first, with its OCR candidates (earlier cars still at the lane follow).
  const read = api.w.lprReads.find((r) => r.readId === exp.truthRefs.exitReadId)!;
  assert.equal(read.readQuality, 'LOW_CONFIDENCE');
  assert.deepEqual(plateOptions(api, exp.trigger.configuredLaneId).slice(0, 2).map((o) => o.plate), read.candidates.map((c) => c.plate));
});

test('action loop: UC03 timeout resolved end to end with compact context', async () => {
  const { api, exp } = world('UC03-timeout-after-capture');
  const sid = exp.truthRefs.sessionId as string, ref = exp.truthRefs.processorRef as string, lane = exp.trigger.laneId;
  const call = api.w.calls.find((c) => c.callId === exp.trigger.callId)!;
  api.setNow(call.startedAt.ms + 20 * SEC);
  const mock = await mockOpenAi([
    'not json', // invalid reply: the loop must recover
    { why: 'payment issue', do: [{ a: 'set_workflow', p: { uc: 'UC03', reason: 'reader timeout' } }, { a: 'find_payments', p: { sessionId: sid } }, { a: 'tell_caller', p: { message: 'One moment.' } }] },
    { why: 'captured, not posted', do: [{ a: 'link_payment', p: { processorRef: ref, sessionId: sid } }] },
    { why: 'paid', do: [{ a: 'open_barrier', p: { laneId: lane, sessionId: sid, reason: `paid ${ref}` } }] },
    (user: string) => ({ why: 'left', do: [{ a: 'close_session', p: { sessionId: sid, laneId: lane, passageId: user.match(/passageIds=\["?(PSG-\d+)/)![1] } }] }),
    { why: 'done', do: [{ a: 'submit_resolution', p: { classification: 'TIMEOUT_AFTER_CAPTURE', summary: 's', evidenceIds: [ref, sid], escalated: false, customerReply: 'Have a good evening.', outcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' } } }] },
  ]);
  const events: AgentEvent[] = [];
  const agent = new AgentCase(api, {
    callId: call.callId, caseRef: 'CASE-T', approver: async (role) => `TEST-${role}`, cfg: mock.cfg, onEvent: (e) => events.push(e),
    plate: confirmPlate(plateOptions(api, lane), 'VBX1268'),
  });
  await agent.start();
  mock.close();

  assert.equal(agent.error, undefined);
  assert.equal(agent.useCase, 'UC03');
  assert.equal(agent.resolution?.outcomes.session, 'CLOSED');
  assert.equal(api.findSessions({ sessionId: sid }).data[0].status, 'CLOSED');
  assert.deepEqual(agent.log.map((a) => `${a.action}:${a.gate}`), ['LINK_PAYMENT_TO_SESSION:APPROVED:TEST-OPERATOR', 'BARRIER_OPEN:APPROVED:TEST-OPERATOR', 'CLOSE_SESSION:ALLOW']);
  assert.ok(events.some((e) => e.kind === 'say' && e.text === 'One moment.'));
  assert.deepEqual(agent.tokens, { prompt: 600, cached: 400, completion: 60 });

  // Static system prompt (cacheable) + compact state in the user message.
  assert.ok(mock.seen.every((s) => s.system === mock.seen[0].system));
  const last = mock.seen[mock.seen.length - 1].user;
  assert.match(last, /VEHICLE: Caller CONFIRMED their plate: VBX1268/);
  assert.ok(last.includes(`find_payments(sessionId=${sid}) => ${ref} $`), last);
  assert.match(last, /find_payments\(sessionId=PS-\d+\) => PRC\d+ \$\d+\.\d\d .*status=CAPTURED posted=N/);
  assert.match(last, /WORKFLOW: UC03 SOP/);
  assert.ok(last.length < 6000, `context too large: ${last.length} chars`);
});

test('action loop: gated action before set_workflow is blocked with a hint; ask_caller waits for the caller', async () => {
  const { api, exp } = world('UC03-card-declined');
  const call = api.w.calls.find((c) => c.callId === exp.trigger.callId)!;
  api.setNow(call.startedAt.ms + 10 * SEC);
  const mock = await mockOpenAi([
    { why: 'x', do: [{ a: 'open_barrier', p: { laneId: exp.trigger.laneId, reason: 'x' } }, { a: 'tell_caller', p: { message: 'never said' } }] },
    { why: 'ask', do: [{ a: 'ask_caller', p: { question: 'Which lane are you at?' } }, { a: 'submit_resolution', p: {} }] },
    (user: string) => {
      assert.match(user, /call set_workflow first/);
      assert.match(user, /C: The exit\./);
      return {
        why: 'done',
        do: [
          { a: 'page_staff', p: { role: 'MANAGER_PRIMARY', message: 'Caller at the exit needs help' } },
          { a: 'submit_resolution', p: { classification: 'X', summary: '', evidenceIds: [], escalated: true, customerReply: 'ok', outcomes: { customer: 'HANDED_OFF', physical: 'PENDING', financial: 'PENDING_REVIEW', session: 'OPEN_PENDING' } } },
        ],
      };
    },
  ]);
  const said: string[] = [];
  const agent = new AgentCase(api, {
    callId: call.callId, caseRef: 'CASE-T', approver: async () => 'T', cfg: mock.cfg, interactiveCaller: true,
    onEvent: (e) => e.kind === 'say' && said.push(e.text),
  });
  await agent.start();
  assert.equal(agent.log[0].gate, 'BLOCKED');
  assert.deepEqual(said, ['Which lane are you at?']); // the turn stopped at the block, then at the question
  assert.equal(agent.pendingAsk, 'Which lane are you at?');
  assert.equal(agent.resolution, null);
  await agent.callerSays('The exit.');
  mock.close();
  assert.equal(agent.resolution?.escalated, true);
});
