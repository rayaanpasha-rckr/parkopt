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
import { llmConfig } from './llm.ts';
import { confirmPlate, plateOptions, type PlateOption } from './plates.ts';
import { AgentCase, type AgentEvent } from './orchestrator.ts';
import { catalog, prepareSim, type Prepared } from './simulate.ts';
import { CARD_OUTCOMES, type CardOutcome } from '../systems/payments.ts';
import { listenAudio, listenEnd, listenStart, STT_SAMPLE_RATE, synthesize, voiceConfig, VOICES } from './voice.ts';

try {
  process.loadEnvFile(path.resolve(import.meta.dirname, '../../.env'));
} catch { /* no .env */ }

const PORT = Number(process.env.PORT ?? 3000);
const UI_FILE = path.resolve(import.meta.dirname, 'ui.html');
const CHAT_FILE = path.resolve(import.meta.dirname, 'chat.html');
const WEB_DIR = path.resolve(import.meta.dirname, 'web');
const MAX_STT_BYTES = 10 * 2 * 16000; // one streamed chunk: at most 10 s of 16 kHz 16-bit mono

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
  started: boolean; // agent started (on the caller's first message)
  plates: PlateOption[]; // vehicles the lane camera read when the call opened
  plateDone: boolean; // caller confirmed (or skipped) their plate
}

let session: Session | null = null;
let prepared: Prepared | null = null; // the simulation the chat user generated and is about to enter
let history: UiEvent[] = [];
const clients = new Set<http.ServerResponse>();
const approvals = new Map<string, (approver: string | null) => void>();
let approvalSeq = 0;
// The customer's card reader: resolves with how their tap went (null = they did not pay).
let cardTap: ((outcome: CardOutcome | null) => void) | null = null;

function send(ev: UiEvent): void {
  const e = { ...ev, ts: Date.now() }; // wall-clock time, so a page replaying history still shows real durations
  history.push(e);
  const line = `data: ${JSON.stringify(e)}\n\n`;
  for (const c of clients) c.write(line);
}

function sendState(): void {
  if (!session) return;
  const a = session.agent;
  send({
    kind: 'state', busy: session.busy, mode: session.mode, staffId: session.staffId, now: session.api.now().local.slice(11, 19),
    useCase: a.useCase, waitingForCaller: !!a.pendingAsk, started: session.started, plateDone: session.plateDone, resolved: !!a.resolution, pendingApprovals: approvals.size, waitingForCard: !!cardTap,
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
  cardTap?.(null);
  cardTap = null;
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

interface NewCall {
  scenarioId?: string;
  /** A generated simulation (chat): its own world, with only that situation injected. */
  prepared?: Prepared;
  stationId?: string;
  at?: string;
  autoOperator?: boolean;
  /** Chat: the user pays at the card reader themselves. */
  customerPays?: boolean;
  /** The caller talks (speech recognition) and hears replies (text-to-speech). */
  voice?: boolean;
}

/**
 * Opens a call on a fresh copy of the world. With a scenario, the clock is set to the moment that
 * scenario's caller pressed the intercom, so the lane really has that problem. The agent is created
 * but not started: it starts on the caller's first message.
 */
function openCall(body: NewCall): Session {
  session?.agent.stop();
  cancelApprovals();

  // A clone, so the same simulation can be replayed from scratch.
  const world = body.prepared ? structuredClone(body.prepared.world) : loadWorld();
  const api = new SimDesignaApi(createSim(world, `ui:${Date.now()}`));
  let stationId = body.stationId ?? 'ICM-X01';
  let startMs: number;
  if (body.prepared) {
    const orig = world.calls.find((c) => c.callId === body.prepared!.expected.trigger.callId)!;
    stationId = orig.stationId;
    startMs = orig.startedAt.ms;
  } else if (body.scenarioId) {
    const row = loadScenarioIndex().find((s) => s.scenarioId === body.scenarioId);
    if (!row) throw new Error(`Unknown scenario ${body.scenarioId}`);
    const orig = world.calls.find((c) => c.callId === row.callId)!;
    stationId = orig.stationId;
    startMs = orig.startedAt.ms;
  } else {
    const at = body.at ?? '17:30';
    startMs = localToMs(world.meta.businessDate, at.length === 5 ? `${at}:00` : at, world.facility.tz);
  }
  const st = world.facility.intercomStations.find((s) => s.stationId === stationId);
  if (!st) throw new Error(`Unknown station ${stationId}`);
  const callId = `CALL-LIVE-${String(Date.now()).slice(-5)}`;
  world.calls.push({
    callId, stationId, configuredLaneId: st.configuredLaneId, startedAt: stamp(startMs, world.facility.tz),
    endedAt: stamp(startMs + 30 * 60 * SEC, world.facility.tz), channel: 'INTERCOM', mediaRef: 'typed', transcript: [],
  });
  api.setNow(startMs + 2 * SEC);
  const caseRef = `CASE-${callId.slice(10)}`;

  const agent = new AgentCase(api, {
    callId, caseRef, interactiveCaller: true, liveStaff: true, voice: !!body.voice,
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
    cardReader: body.customerPays
      ? (amountCents) =>
          new Promise((resolve) => {
            cardTap?.(null);
            cardTap = (outcome) => {
              cardTap = null;
              send({ kind: 'card-done', outcome });
              sendState();
              resolve(outcome);
            };
            send({ kind: 'card-reader', amountCents });
            sendState();
          })
      : undefined,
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
  const lane = world.facility.lanes.find((l) => l.laneId === st.configuredLaneId);
  session = {
    api, agent, laneId: st.configuredLaneId, caseRef, busy: false, mode: 'ai', staffId: null, pages: [], staffActions: 0,
    started: false, plates: plateOptions(api, st.configuredLaneId), plateDone: false,
  };
  history = [];
  send({
    kind: 'call-started', callId, caseRef, stationId, laneId: st.configuredLaneId, laneName: lane?.name ?? st.configuredLaneId,
    direction: lane?.direction ?? null, scenarioId: body.prepared?.brief.scenarioId ?? body.scenarioId ?? null, simId: body.prepared?.simId ?? null, now: api.now().local.slice(11, 19),
  });
  return session;
}

/** Caller's words: the first message starts the agent, later ones continue it. */
function callerMessage(s: Session, text: string): void {
  send({ kind: 'caller', text });
  if (s.mode !== 'ai') return; // a staff member is on the call
  if (!s.started) {
    s.started = true;
    const call = s.api.w.calls.find((c) => c.callId === s.agent.o.callId)!;
    s.api.advance(3 * SEC);
    call.transcript.push({ offsetSec: Math.round((s.api.now().ms - call.startedAt.ms) / SEC), speaker: 'CALLER', text });
    void run(() => s.agent.start());
  } else void run(() => s.agent.callerSays(text));
}

/** Staff console start: open the call and start the agent with the caller's first words (plate not asked). */
function startCall(body: NewCall & { text?: string }): void {
  const text = (body.text ?? '').trim();
  if (!text) throw new Error('Say something to start the call.');
  const s = openCall(body);
  s.plateDone = true;
  callerMessage(s, text);
}

// ---------------------------------------------------------------- chat start: LPR-first

function chatStart(body: NewCall): void {
  const s = openCall({ ...body, autoOperator: body.autoOperator !== false, customerPays: true });
  // Trigger: show the vehicles the lane camera just read and let the caller confirm theirs.
  send({ kind: 'plates', options: s.plates.map((o) => ({ plate: o.plate, vehicle: o.vehicle, at: o.at })) });
  sendState();
}

function chatPlate(answer: string | null): void {
  const s = session!;
  if (s.plateDone) throw new Error('Plate already confirmed.');
  const c = confirmPlate(s.plates, answer);
  s.agent.o.plate = c;
  s.plateDone = true;
  send({ kind: 'plate-confirmed', status: c.status, plate: c.plate });
  sendState();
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

/** The headline of the last proof report (reports/proof-report.md), as written there. Null if none has been run. */
function proofSummary() {
  const file = path.resolve(import.meta.dirname, '../../reports/proof-report.md');
  if (!fs.existsSync(file)) return { available: false };
  const md = fs.readFileSync(file, 'utf8');
  const head = md.split('## Headline')[1]?.split('\n## ')[0] ?? '';
  const rows = [...head.matchAll(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|$/gm)]
    .map((m) => ({ label: m[1].replace(/\*\*/g, ''), value: m[2].replace(/\*\*/g, '') }))
    .filter((r) => r.label && !/^-+$/.test(r.label) && r.label !== ' ');
  const find = (re: RegExp) => rows.find((r) => re.test(r.label))?.value ?? null;
  const generated = /^Generated (.+)$/m.exec(md)?.[1] ?? null;
  return {
    available: true,
    generated,
    calls: /(\d+) calls/.exec(generated ?? '')?.[1] ?? null,
    correct: find(/handled correctly/i),
    automated: find(/fully automated/i),
    handoffs: find(/handed to a person/i),
    incidents: find(/safety incidents/i),
    time: find(/handling time/i),
    cost: find(/cost per call/i),
  };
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
    if (req.method === 'GET' && p.startsWith('/web/')) {
      // Shared design system and components for both pages. Only plain files directly in web/.
      const name = p.slice(5);
      const type = { css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' }[name.split('.').pop() ?? ''];
      const file = path.join(WEB_DIR, name);
      if (!/^[\w.-]+$/.test(name) || !type || !fs.existsSync(file)) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache' });
      res.end(fs.readFileSync(file));
      return;
    }
    if (req.method === 'GET' && p === '/api/setup') return json(res, 200, setupInfo());
    if (req.method === 'GET' && p === '/api/proof') return json(res, 200, proofSummary());
    if (req.method === 'GET' && p === '/api/sim/catalog') {
      const cfg = llmConfig();
      return json(res, 200, { groups: catalog(), model: cfg.model, hasKey: cfg.local || !!cfg.apiKey });
    }
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      for (const e of history) res.write(`data: ${JSON.stringify(e)}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && p === '/api/voice') {
      const v = voiceConfig();
      return json(res, 200, { enabled: v.enabled, sampleRate: STT_SAMPLE_RATE, voice: v.agentVoice, voices: VOICES });
    }
    if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });

    // Voice (AWS). Live listening: start, stream raw PCM chunks (read before the JSON body), end.
    if (p.startsWith('/api/voice/') && !voiceConfig().enabled) return json(res, 503, { error: 'Voice is not set up on this server (set AWS_REGION).' });
    if (p === '/api/voice/listen') return json(res, 200, { id: listenStart() });
    if (p === '/api/voice/listen/audio') {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_STT_BYTES) return json(res, 413, { error: 'Audio chunk too large.' });
        chunks.push(c);
      }
      return json(res, 200, listenAudio(String(url.searchParams.get('id')), Buffer.concat(chunks)));
    }
    if (p === '/api/voice/listen/end') return json(res, 200, { text: await listenEnd(String(url.searchParams.get('id'))) });
    const body = await readBody(req);
    if (p === '/api/voice/tts') {
      const text = String(body.text ?? '').trim();
      if (!text) return json(res, 400, { error: 'Nothing to say.' });
      const audio = await synthesize(text, typeof body.voice === 'string' ? body.voice : undefined);
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audio.length, 'cache-control': 'no-store' });
      res.end(audio);
      return;
    }

    if (p === '/api/sim/create') {
      prepared = prepareSim(body.scenarioId ? String(body.scenarioId) : undefined);
      return json(res, 200, prepared.brief);
    }
    if (p === '/api/chat/start') {
      const autoOperator = body.autoOperator !== false;
      const voice = body.voice === true;
      if (body.simId) {
        if (!prepared || prepared.simId !== body.simId) return json(res, 409, { error: 'That simulation is no longer loaded. Start a new one.' });
        chatStart({ prepared, autoOperator, voice });
      } else chatStart({ scenarioId: body.scenarioId ? String(body.scenarioId) : undefined, autoOperator, voice });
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
      if (!s.plateDone) return json(res, 409, { error: 'Confirm your plate first.' });
      callerMessage(s, t);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/chat/channel') {
      // The caller switched between the voice call and the text chat mid-call: the agent writes for that channel.
      s.agent.o.voice = body.voice === true;
      return json(res, 200, { ok: true, voice: s.agent.o.voice });
    }
    if (p === '/api/chat/plate') {
      chatPlate(typeof body.plate === 'string' ? body.plate : null);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/chat/card') {
      if (!cardTap) return json(res, 409, { error: 'The card reader is not waiting for a payment.' });
      const o = body.outcome === null ? null : String(body.outcome);
      if (o !== null && !(CARD_OUTCOMES as string[]).includes(o)) return json(res, 400, { error: `Unknown card outcome ${o}` });
      cardTap(o as CardOutcome | null);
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
  const v = voiceConfig();
  console.log(`Chat: http://localhost:${PORT}   Staff console: http://localhost:${PORT}/console   (model ${cfg.model}${cfg.local || cfg.apiKey ? '' : ', NO API KEY SET'}; voice ${v.enabled ? `AWS ${v.region}, Polly ${v.agentVoice}` : 'off, set AWS_REGION'})`);
});
