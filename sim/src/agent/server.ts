// Local support desk UI.
//   node src/agent/server.ts        -> http://localhost:3000
// Customer side: talk to the AI at an intercom. Staff side: approve AI actions, receive escalations,
// join the call, talk to the customer, open the barrier, close the case.
// One call at a time. Each new call starts from a fresh copy of data/ (nothing is saved).

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { SimDesignaApi } from '../api/designa-api.ts';
import { localToMs, SEC, stamp } from '../core/clock.ts';
import { createSim } from '../core/sim.ts';
import { loadScenarioIndex, loadWorld } from '../store.ts';
import { currentLaneSession } from './guard.ts';
import { chat, llmConfig } from './llm.ts';
import { AgentCase, type AgentEvent } from './orchestrator.ts';

try {
  process.loadEnvFile(path.resolve(import.meta.dirname, '../../.env'));
} catch { /* no .env */ }

const PORT = Number(process.env.PORT ?? 3000);
const UI_FILE = path.resolve(import.meta.dirname, 'ui.html');
const CHAT_FILE = path.resolve(import.meta.dirname, 'chat.html');

type UiEvent = AgentEvent | { kind: string; [k: string]: unknown };
type Mode = 'ai' | 'staff' | 'closed';

interface Session {
  api: SimDesignaApi;
  agent: AgentCase;
  laneId: string;
  caseRef: string;
  busy: boolean;
  mode: Mode;
  staffId: string | null; // staff member on the call
  pages: string[]; // page ids sent by the AI
  staffActions: number;
}

let session: Session | null = null;
let history: UiEvent[] = [];
const clients = new Set<http.ServerResponse>();
const approvals = new Map<string, (approver: string | null) => void>();
let approvalSeq = 0;

function send(e: UiEvent): void {
  history.push(e);
  const line = `data: ${JSON.stringify(e)}\n\n`;
  for (const c of clients) c.write(line);
}

function sendState(): void {
  if (!session) return;
  const a = session.agent;
  send({
    kind: 'state', busy: session.busy, mode: session.mode, staffId: session.staffId, now: session.api.now().local.slice(11, 19),
    useCase: a.useCase, waitingForCaller: !!a.pendingAsk, resolved: !!a.resolution, pendingApprovals: approvals.size,
  });
}

async function run(job: () => Promise<void>): Promise<void> {
  if (!session) return;
  session.busy = true;
  sendState();
  try {
    await job();
  } catch (e) {
    send({ kind: 'error', message: (e as Error).message });
  }
  if (session) {
    session.busy = false;
    sendState();
  }
}

function cancelApprovals(): void {
  for (const resolve of [...approvals.values()]) resolve(null);
  approvals.clear();
}

// ---------------------------------------------------------------- setup + start

function setupInfo() {
  const world = loadWorld();
  const scenarios = loadScenarioIndex().map((s) => {
    const call = world.calls.find((c) => c.callId === s.callId)!;
    return {
      scenarioId: s.scenarioId, useCase: s.useCase, title: s.title, stationId: call.stationId,
      time: call.startedAt.local.slice(11, 19),
      callerText: call.transcript.filter((l) => l.speaker === 'CALLER').map((l) => l.text).join(' '),
    };
  });
  const cfg = llmConfig();
  const staff = world.staff.map((s) => ({ staffId: s.staffId, name: s.name, role: s.role }));
  return { stations: world.facility.intercomStations, scenarios, staff, model: cfg.model, baseUrl: cfg.baseUrl, local: cfg.local, hasKey: cfg.local || !!cfg.apiKey };
}

function startCall(body: { scenarioId?: string; stationId?: string; at?: string; text?: string; autoOperator?: boolean }): void {
  const text = (body.text ?? '').trim();
  if (!text) throw new Error('Say something to start the call.');
  session?.agent.stop();
  cancelApprovals();

  const world = loadWorld();
  const api = new SimDesignaApi(createSim(world, `ui:${Date.now()}`));
  let stationId = body.stationId ?? 'ICM-X01';
  let startMs: number;
  let nowMs: number;
  if (body.scenarioId) {
    const row = loadScenarioIndex().find((s) => s.scenarioId === body.scenarioId);
    if (!row) throw new Error(`Unknown scenario ${body.scenarioId}`);
    const orig = world.calls.find((c) => c.callId === row.callId)!;
    stationId = orig.stationId;
    startMs = orig.startedAt.ms;
    nowMs = startMs + (Math.max(0, ...orig.transcript.map((l) => l.offsetSec)) + 1) * SEC;
  } else {
    const at = body.at ?? '17:30';
    startMs = localToMs(world.meta.businessDate, at.length === 5 ? `${at}:00` : at, world.facility.tz);
    nowMs = startMs + 5 * SEC;
  }
  const st = world.facility.intercomStations.find((s) => s.stationId === stationId);
  if (!st) throw new Error(`Unknown station ${stationId}`);
  const callId = `CALL-LIVE-${String(Date.now()).slice(-5)}`;
  world.calls.push({
    callId, stationId, configuredLaneId: st.configuredLaneId, startedAt: stamp(startMs, world.facility.tz),
    endedAt: stamp(startMs + 30 * 60 * SEC, world.facility.tz), channel: 'INTERCOM', mediaRef: 'typed',
    transcript: [{ offsetSec: 0, speaker: 'CALLER', text }],
  });
  api.setNow(nowMs);
  const caseRef = `CASE-${callId.slice(10)}`;

  const agent = new AgentCase(api, {
    callId, caseRef, interactiveCaller: true, liveStaff: true,
    onEvent: (e) => {
      send(e);
      // An accepted page becomes an escalation card on the staff console.
      if (e.kind === 'tool' && e.name === 'page_staff' && e.gate === 'ALLOW' && session) {
        try {
          const out = JSON.parse(e.output);
          if (out.accepted) {
            session.pages.push(String(out.detail.pageId));
            send({ kind: 'escalation', pageId: out.detail.pageId, staffId: out.staffId, staffName: out.staffName, role: e.args.role, message: e.args.message, at: api.now().local.slice(11, 19) });
          }
        } catch { /* ignore malformed output */ }
      }
    },
    approver: (role, what) =>
      new Promise((resolve) => {
        // Chat page option: routine OPERATOR approvals are given automatically (the gate still checks every action).
        // MANAGER / FINANCE decisions always go to a person.
        if (body.autoOperator && role === 'OPERATOR') {
          send({ kind: 'auto-approved', role, what });
          resolve('AUTO-OPERATOR');
          return;
        }
        const id = `APR-${++approvalSeq}`;
        approvals.set(id, (who) => {
          approvals.delete(id);
          send({ kind: 'approval-done', id, approved: !!who });
          resolve(who);
          sendState();
        });
        send({ kind: 'approval', id, role, what });
        sendState();
      }),
  });
  session = { api, agent, laneId: st.configuredLaneId, caseRef, busy: false, mode: 'ai', staffId: null, pages: [], staffActions: 0 };
  history = [];
  send({ kind: 'call-started', callId, caseRef, stationId, laneId: st.configuredLaneId, scenarioId: body.scenarioId ?? null, now: api.now().local.slice(11, 19) });
  send({ kind: 'caller', text });
  void run(() => agent.start());
}

// ---------------------------------------------------------------- chat-only start

/**
 * Chat page: the customer only types. Pick the planted situation (scenario) that best matches their
 * first message, so the lane really has that problem. Falls back to free play when nothing fits.
 */
async function pickScenario(text: string): Promise<{ scenarioId: string; title: string } | null> {
  const list = setupInfo().scenarios;
  const menu = list.map((s) => `${s.scenarioId}: ${s.title}. Original caller said: "${s.callerText}"`).join('\n');
  const prompt = `A customer at a parking lane intercom typed the message below. Pick the ONE situation from the list that best matches it.
If the message describes no parking problem at all (e.g. just "hi"), answer "NONE".

Situations:
${menu}

Customer message: "${text}"

Reply with JSON only: {"scenarioId":"<id from the list, or NONE>"}`;
  try {
    const r = await chat(llmConfig(), { messages: [{ role: 'user', content: prompt }], json: true });
    const id = String(JSON.parse(r.message.content ?? '{}').scenarioId ?? '');
    const hit = list.find((s) => s.scenarioId === id);
    return hit ? { scenarioId: hit.scenarioId, title: hit.title } : null;
  } catch {
    return null;
  }
}

let chatStarting = false;
async function chatStart(text: string, autoOperator: boolean): Promise<void> {
  if (!text.trim()) throw new Error('Say something to start.');
  if (chatStarting) throw new Error('Already connecting. One moment.');
  chatStarting = true;
  try {
    const pick = await pickScenario(text);
    startCall({ scenarioId: pick?.scenarioId, stationId: 'ICM-X01', at: '17:30', text, autoOperator });
    send({ kind: 'situation', scenarioId: pick?.scenarioId ?? null, title: pick?.title ?? 'No planted problem (free play)' });
  } finally {
    chatStarting = false;
  }
}

// ---------------------------------------------------------------- staff actions

function staffJoin(staffId: string): void {
  const s = session!;
  if (s.mode === 'closed') throw new Error('The case is closed.');
  const member = s.api.w.staff.find((m) => m.staffId === staffId);
  if (!member) throw new Error(`Unknown staff ${staffId}`);
  s.agent.stop();
  cancelApprovals();
  s.mode = 'staff';
  s.staffId = staffId;
  // Acknowledge the AI's pages: the simulator now records that a person answered.
  for (const pageId of s.pages) {
    const p = s.api.w.pages.find((x) => x.pageId === pageId);
    if (p && p._simAckAtMs === null) p._simAckAtMs = s.api.now().ms;
  }
  send({ kind: 'staff-joined', staffId, name: member.name, role: member.role, at: s.api.now().local.slice(11, 19) });
  sendState();
}

function staffAction(action: string, note: string): unknown {
  const s = session!;
  if (s.mode !== 'staff' || !s.staffId) throw new Error('Join the call first.');
  const by = s.staffId;
  const actionId = () => `${s.caseRef}-STAFF-${++s.staffActions}`;
  if (action === 'open_barrier') {
    const cur = currentLaneSession(s.api, s.laneId); // the car at the lane, before it drives out
    const r = s.api.commandBarrierOpen({ actionId: actionId(), laneId: s.laneId, requestedBy: `STAFF:${by}`, approvedBy: by, reason: note || 'Staff decision' });
    const passageId = (r.detail.passageIds as string[] | undefined)?.[0];
    let closed: unknown = null;
    if (passageId && cur) {
      // Vehicle left: close its session (approved by staff, so unpaid sessions can close too).
      closed = s.api.closeSession({ actionId: actionId(), sessionId: cur.sessionId, laneId: s.laneId, passageId, approvedBy: by });
    }
    send({ kind: 'staff-action', action: 'Barrier opened', detail: `${r.status}${passageId ? `, passage ${passageId}` : ''}${cur ? `, session ${cur.sessionId} ${closed && (closed as { accepted: boolean }).accepted ? 'closed' : 'left open'}` : ''}`, by });
    sendState();
    return { barrier: r, closed };
  }
  if (action === 'close_case') {
    s.mode = 'closed';
    send({ kind: 'case-closed', by, note: note || '(no note)' });
    sendState();
    return { ok: true };
  }
  throw new Error(`Unknown staff action ${action}`);
}

// ---------------------------------------------------------------- http

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let s = '';
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/console')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(p === '/' ? CHAT_FILE : UI_FILE));
      return;
    }
    if (req.method === 'GET' && p === '/api/setup') return json(res, 200, setupInfo());
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      for (const e of history) res.write(`data: ${JSON.stringify(e)}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });
    const body = await readBody(req);

    if (p === '/api/chat-start') {
      await chatStart(String(body.text ?? ''), body.autoOperator !== false);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/start') {
      startCall(body as Parameters<typeof startCall>[0]);
      return json(res, 200, { ok: true });
    }
    if (!session) return json(res, 400, { error: 'Start a call first.' });
    const s = session;

    if (p === '/api/say') {
      const t = String(body.text ?? '').trim();
      if (!t) return json(res, 400, { error: 'Empty message.' });
      if (s.mode === 'ai' && s.busy) return json(res, 409, { error: 'The agent is still working. Wait for it.' });
      send({ kind: 'caller', text: t });
      if (s.mode === 'ai') void run(() => s.agent.callerSays(t)); // otherwise a staff member is on the call
      return json(res, 200, { ok: true });
    }
    if (p === '/api/approve') {
      const resolve = approvals.get(String(body.id));
      if (!resolve) return json(res, 404, { error: 'No such pending approval.' });
      resolve(body.approve ? `STAFF-${String(body.staffId ?? 'OPERATOR')}` : null);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/staff/join') {
      staffJoin(String(body.staffId ?? 'MGR-01'));
      return json(res, 200, { ok: true });
    }
    if (p === '/api/staff/say') {
      const t = String(body.text ?? '').trim();
      if (s.mode !== 'staff') return json(res, 400, { error: 'Join the call first.' });
      if (t) send({ kind: 'staff-say', text: t, staffId: s.staffId });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/staff/action') return json(res, 200, staffAction(String(body.action), String(body.note ?? '')));
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    json(res, 400, { error: (e as Error).message });
  }
});

server.listen(PORT, () => {
  const cfg = llmConfig();
  console.log(`Chat: http://localhost:${PORT}   Staff console: http://localhost:${PORT}/console   (model ${cfg.model}${cfg.local || cfg.apiKey ? '' : ', NO API KEY SET'})`);
});
