// The orchestration layer:
//   1. TRIAGE   - one LLM call: caller's words + live lane snapshot -> which use case (UC01..UC05)
//   2. SOP      - load rules/ucXX.json for that use case
//   3. RESOLVE  - tool loop: investigate, decide, act (actions pass through the gate), submit a resolution
// The answer keys (data/scenarios/*/expected.json) are never read here.

import fs from 'node:fs';
import path from 'node:path';
import type { SimDesignaApi } from '../api/designa-api.ts';
import { SEC } from '../core/clock.ts';
import { chat, llmConfig, type ChatMessage, type LlmConfig } from './llm.ts';
import { currentLaneSession, type CaseContext, type Sop } from './guard.ts';
import { OUTCOMES, runTool, toolsFor, type ActionLogEntry, type Approver, type ToolEnv } from './tools.ts';

const RULES_DIR = path.resolve(import.meta.dirname, '../../rules');
const USE_CASES = ['UC01', 'UC02', 'UC03', 'UC04', 'UC05'] as const;
const MAX_STEPS = 25;

export function loadSop(useCase: string): Sop {
  return JSON.parse(fs.readFileSync(path.join(RULES_DIR, `${useCase.toLowerCase()}.json`), 'utf8'));
}

export interface Resolution {
  classification: string;
  summary: string;
  evidenceIds: string[];
  escalated: boolean;
  escalatedTo?: string;
  customerReply: string;
  outcomes: Record<keyof typeof OUTCOMES, string>;
}

export interface CaseResult {
  caseRef: string;
  callId: string;
  useCase: string;
  triageReason: string;
  resolution: Resolution | null;
  actions: ActionLogEntry[];
  steps: number;
  tokens: { prompt: number; completion: number };
  error?: string;
}

export interface RunOptions {
  callId: string;
  caseRef: string;
  approver: Approver;
  trace?: (line: string) => void;
  cfg?: LlmConfig;
}

// ---------------------------------------------------------------- 1. triage

function laneSnapshot(api: SimDesignaApi): string {
  const now = api.now().ms;
  const evs = api.getLaneEvents({ fromMs: now - 3 * 60 * SEC }).data;
  return evs
    .map((e) => {
      const refs = Object.entries(e.refs).map(([k, v]) => `${k}=${v}`).join(' ');
      const d = e.data as Record<string, unknown>;
      const extra = ['reason', 'message', 'prompt', 'readerResult', 'plate'].filter((k) => d[k] !== undefined).map((k) => `${k}=${JSON.stringify(d[k])}`).join(' ');
      return `${e.occurredAt.local.slice(11, 19)} ${e.laneId ?? '-'} ${e.type} ${refs} ${extra}`.trim();
    })
    .join('\n');
}

async function triage(cfg: LlmConfig, api: SimDesignaApi, callId: string, tokens: CaseResult['tokens']) {
  const call = api.getCall(callId).data;
  if (!call) throw new Error(`Call ${callId} not visible at ${api.now().local}`);
  const sops = USE_CASES.map((uc) => {
    const r = loadSop(uc);
    return `${uc} - ${r.workflow}: ${r.eligibility}${r.routing ? ` Routing: ${JSON.stringify(r.routing)}` : ''}`;
  }).join('\n');
  const transcript = call.transcript.map((l) => `${l.speaker}: ${l.text}`).join('\n');
  const prompt = `You triage intercom calls at a parking facility. Pick the ONE workflow that fits.

Workflows:
${sops}

Pick UC05 only if the caller dialled by mistake, asks for a person, the lane evidence contradicts the station's configured lane, or the matter needs a manager decision (e.g. a fee dispute). Otherwise pick the specific UC01-UC04 problem.

Call ${call.callId} at station ${call.stationId}, configured lane ${call.configuredLaneId}, started ${call.startedAt.local.slice(11, 19)}.
Caller said:
${transcript}

Lane events in the last 3 minutes (all lanes):
${laneSnapshot(api) || '(none)'}

Reply with JSON only: {"useCase":"UC0x","reason":"one sentence"}`;

  for (let i = 0; i < 2; i++) {
    const r = await chat(cfg, { messages: [{ role: 'user', content: prompt }], json: true });
    tokens.prompt += r.usage?.prompt_tokens ?? 0;
    tokens.completion += r.usage?.completion_tokens ?? 0;
    try {
      const j = JSON.parse(r.message.content ?? '{}');
      if (USE_CASES.includes(j.useCase)) return { useCase: j.useCase as string, reason: String(j.reason ?? ''), lane: call.configuredLaneId, stationId: call.stationId };
    } catch { /* retry */ }
  }
  throw new Error('Triage did not return a valid use case.');
}

/**
 * Keeps requests small: the latest tool results are sent in full, older ones are shortened.
 * Every step re-sends the whole history, so without this a case quickly outgrows free-tier limits.
 */
const KEEP_FULL = 4;
const OLD_RESULT_CHARS = 350;
function trimHistory(messages: ChatMessage[]): ChatMessage[] {
  const toolIdx = messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []));
  const old = new Set(toolIdx.slice(0, Math.max(0, toolIdx.length - KEEP_FULL)));
  return messages.map((m, i) =>
    old.has(i) && m.role === 'tool' && m.content.length > OLD_RESULT_CHARS
      ? { ...m, content: m.content.slice(0, OLD_RESULT_CHARS) + '...(older result shortened; call the tool again if you need it)' }
      : m,
  );
}

// ---------------------------------------------------------------- 3. resolve

function currentVehicleNote(api: SimDesignaApi, laneId: string): string {
  const cur = currentLaneSession(api, laneId);
  return cur
    ? `Vehicle at the lane now: the lane's current transaction is session ${cur.sessionId} (since ${cur.since}). Events on this lane before that belong to OTHER vehicles that already left; never act on their sessions.`
    : 'No session is linked to the vehicle at the lane yet (e.g. lost ticket). Events on this lane from earlier vehicles are NOT this caller.';
}

function systemPrompt(ctx: CaseContext, api: SimDesignaApi): string {
  return `You are the exception-handling agent for a parking facility (DESIGNA PARCS). A customer is on the intercom.
Resolve the case by following the SOP below exactly. Now is ${api.now().local.slice(11, 19)} local on ${api.w.meta.businessDate}.

Case ${ctx.caseRef}: call ${ctx.callId}, station ${ctx.stationId}, configured lane ${ctx.laneId}. Workflow ${ctx.useCase}.
${currentVehicleNote(api, ctx.laneId)}

SOP (${ctx.sop.ruleId}):
${JSON.stringify(ctx.sop)}

How to work:
- Investigate first with the read tools. Base every conclusion on records you read; never guess ids, times, plates or amounts.
- Be efficient: never repeat a query with the same arguments. If a search finds nothing, try at most one broader search (e.g. plateFuzzy or a wider time window), then treat it as not found and follow the SOP.
- Collect the SOP's requiredEvidence before acting. If it cannot be verified, escalate per the SOP instead of acting.
- Take only actions listed in the SOP. Action tools are checked by a safety gate and may need human approval; if one is blocked or refused, do not retry it the same way; adapt or escalate.
- Approvals are built into the action tools: when the SOP says an action needs OPERATOR or MANAGER approval, just CALL THAT ACTION TOOL. The gate asks the right person and returns their decision. Never page staff merely to get an approval; that is a failure.
- If the evidence supports a resolution the SOP allows, carry it out yourself to the end (e.g. link the payment, open the barrier, close the session). Page staff only when an SOP escalateWhen condition is met, an approval was refused, or the caller asks for a person.
- Never do anything in the SOP's neverAllowed list.
- A barrier ACK is not proof of exit; close a session only with a passageId from the barrier result or a VEHICLE_PASSAGE event.
- When escalating, page the right role with a handoff packet (lane, call, evidence ids, proposed action, authority needed). Page delivery is not acknowledgement: use wait + check_page, and page the backup role if the SOP timer passes without acknowledgement.
- If the caller asks for a person, page a manager immediately and stop automated handling.
- Talk to the caller only through tell_caller (no answer needed) and ask_caller (waits for their answer). Short, plain, polite sentences; never mention internal ids or tools to the caller.
- Finish by calling submit_resolution exactly once. Keep text short.`;
}

export type AgentEvent =
  | { kind: 'triage'; useCase: string; reason: string }
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; name: string; args: Record<string, unknown>; gate?: string; output: string }
  | { kind: 'say'; text: string; expectsAnswer: boolean }
  | { kind: 'resolution'; resolution: Resolution }
  | { kind: 'error'; message: string };

export interface CaseOptions extends RunOptions {
  onEvent?: (e: AgentEvent) => void;
  /** Interactive callers answer later via callerSays(); otherwise ask_caller gets an automatic "no answer". */
  interactiveCaller?: boolean;
  /** Staff answer pages in the UI console (see ToolEnv.liveStaff). */
  liveStaff?: boolean;
}

/** One intercom case. start() runs until the agent finishes or waits for the caller; callerSays() continues it. */
export class AgentCase {
  api: SimDesignaApi;
  o: CaseOptions;
  cfg: LlmConfig;
  tokens = { prompt: 0, completion: 0 };
  log: ActionLogEntry[] = [];
  messages: ChatMessage[] = [];
  useCase = '?';
  triageReason = '';
  resolution: Resolution | null = null;
  steps = 0;
  error: string | undefined;
  pendingAsk: string | null = null; // tool_call_id of an unanswered ask_caller
  env: ToolEnv | null = null;
  stopped = false; // a staff member took over the call

  /** Stop the AI (staff took over). The current step finishes; nothing after it runs. */
  stop(): void {
    this.stopped = true;
  }

  constructor(api: SimDesignaApi, o: CaseOptions) {
    this.api = api;
    this.o = o;
    this.cfg = o.cfg ?? llmConfig();
  }

  private emit(e: AgentEvent): void {
    this.o.onEvent?.(e);
    const trace = this.o.trace;
    if (!trace) return;
    if (e.kind === 'triage') trace(`TRIAGE -> ${e.useCase}: ${e.reason}`);
    else if (e.kind === 'thought') trace(`  AI: ${e.text.slice(0, 300)}`);
    else if (e.kind === 'tool') trace(`  -> ${e.name}(${JSON.stringify(e.args)})${e.gate ? ` [${e.gate}]` : ''}`);
    else if (e.kind === 'say') trace(`  AGENT TO CALLER: ${e.text}`);
    else if (e.kind === 'error') trace(`  ERROR: ${e.message}`);
  }

  result(): CaseResult {
    return {
      caseRef: this.o.caseRef, callId: this.o.callId, useCase: this.useCase, triageReason: this.triageReason,
      resolution: this.resolution, actions: this.log, steps: this.steps, tokens: this.tokens, ...(this.error ? { error: this.error } : {}),
    };
  }

  async start(): Promise<void> {
    let tri;
    try {
      tri = await triage(this.cfg, this.api, this.o.callId, this.tokens);
    } catch (e) {
      this.fail((e as Error).message);
      return;
    }
    this.useCase = tri.useCase;
    this.triageReason = tri.reason;
    this.emit({ kind: 'triage', useCase: tri.useCase, reason: tri.reason });
    const ctx: CaseContext = { useCase: tri.useCase, sop: loadSop(tri.useCase), laneId: tri.lane, callId: this.o.callId, stationId: tri.stationId, caseRef: this.o.caseRef };
    this.env = { api: this.api, ctx, approver: this.o.approver, log: this.log, waitedSec: 0, actionSeq: 0, liveStaff: this.o.liveStaff };
    this.messages = [
      { role: 'system', content: systemPrompt(ctx, this.api) },
      { role: 'user', content: `Call ${this.o.callId} is live. Handle it.` },
    ];
    await this.loop();
  }

  /** The caller said something: an answer to a question, or a new remark after the case was resolved. */
  async callerSays(text: string): Promise<void> {
    if (!this.env || this.stopped) return;
    this.api.advance(5 * SEC);
    const call = this.api.w.calls.find((c) => c.callId === this.o.callId);
    if (call) call.transcript.push({ offsetSec: Math.round((this.api.now().ms - call.startedAt.ms) / SEC), speaker: 'CALLER', text });
    if (this.pendingAsk) {
      this.messages.push({ role: 'tool', tool_call_id: this.pendingAsk, content: JSON.stringify({ callerAnswer: text }) });
      this.pendingAsk = null;
    } else {
      this.messages.push({ role: 'user', content: `The caller says: "${text}". Continue the case; call submit_resolution again when done.` });
      this.resolution = null;
    }
    this.error = undefined;
    await this.loop();
  }

  private fail(message: string): void {
    this.error = message;
    this.emit({ kind: 'error', message });
  }

  private async loop(): Promise<void> {
    const env = this.env!;
    const tools = toolsFor(env.ctx.useCase);
    let nudged = 0;
    for (let i = 0; i < MAX_STEPS; i++) {
      if (this.stopped) return;
      this.steps++;
      let r;
      try {
        // Local models have no rate limit and reuse the cached prompt prefix, so send history unchanged there.
        r = await chat(this.cfg, { messages: this.cfg.local ? this.messages : trimHistory(this.messages), tools });
      } catch (e) {
        this.fail((e as Error).message);
        return;
      }
      this.tokens.prompt += r.usage?.prompt_tokens ?? 0;
      this.tokens.completion += r.usage?.completion_tokens ?? 0;
      const calls = r.message.tool_calls ?? [];
      this.messages.push({ role: 'assistant', content: r.message.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
      if (r.message.content?.trim()) this.emit({ kind: 'thought', text: r.message.content.trim() });

      if (!calls.length) {
        if (nudged++ >= 2) break;
        this.messages.push({ role: 'user', content: 'Continue with the tools. When done, call submit_resolution.' });
        continue;
      }

      // Ordinary tools first; ask_caller and submit_resolution last, because they end the turn.
      const order = (n: string) => (n === 'submit_resolution' ? 2 : n === 'ask_caller' ? 1 : 0);
      let stop = false;
      for (const c of [...calls].sort((a, b) => order(a.function.name) - order(b.function.name))) {
        let args: Record<string, unknown> = {};
        try {
          args = c.function.arguments ? JSON.parse(c.function.arguments) : {};
        } catch {
          this.messages.push({ role: 'tool', tool_call_id: c.id, content: '{"error":"Arguments were not valid JSON. Try again."}' });
          continue;
        }
        const name = c.function.name;
        if (this.stopped) {
          this.messages.push({ role: 'tool', tool_call_id: c.id, content: '{"stopped":"Staff took over the call."}' });
          continue;
        }
        if (name === 'tell_caller') {
          this.emit({ kind: 'say', text: String(args.message ?? ''), expectsAnswer: false });
          this.messages.push({ role: 'tool', tool_call_id: c.id, content: '{"said":true}' });
        } else if (name === 'ask_caller') {
          this.emit({ kind: 'say', text: String(args.question ?? ''), expectsAnswer: true });
          if (this.o.interactiveCaller && !stop) {
            this.pendingAsk = c.id;
            stop = true;
          } else {
            this.messages.push({ role: 'tool', tool_call_id: c.id, content: '{"callerAnswer":null,"note":"No answer. Everything the caller said is in get_call."}' });
          }
        } else if (name === 'submit_resolution') {
          if (this.pendingAsk) {
            // Asked a question and tried to finish in the same turn: wait for the answer instead.
            this.messages.push({ role: 'tool', tool_call_id: c.id, content: '{"error":"Waiting for the caller to answer first."}' });
            continue;
          }
          this.resolution = args as unknown as Resolution;
          this.messages.push({ role: 'tool', tool_call_id: c.id, content: '{"submitted":true}' });
          this.emit({ kind: 'resolution', resolution: this.resolution });
          stop = true;
        } else {
          const before = this.log.length;
          const out = await runTool(env, name, args);
          const gate = this.log.length > before ? this.log[this.log.length - 1].gate : undefined;
          this.emit({ kind: 'tool', name, args, gate, output: out });
          this.messages.push({ role: 'tool', tool_call_id: c.id, content: out });
        }
      }
      if (stop) return;
    }
    this.fail('No resolution submitted within the step limit.');
  }
}

/** Non-interactive run (CLI and eval): the caller's words come from the call transcript only. */
export async function handleCall(api: SimDesignaApi, o: RunOptions): Promise<CaseResult> {
  const c = new AgentCase(api, o);
  await c.start();
  return c.result();
}
