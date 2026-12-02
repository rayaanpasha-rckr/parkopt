// The agent: an action loop over a compact case context.
//   Each turn the model gets (1) a static system prompt: workflows, action catalog, rules (cached by OpenAI)
//   and (2) a compact case state: time, vehicle/plate confirmation, workflow SOP, dialog, and a one-line log
//   of every action taken so far. It answers with the next action(s); code executes them through the
//   safety gate, appends one-line results to the log, and asks again until the case is resolved.
// The answer keys (data/scenarios/*/expected.json) are never read here.

import fs from 'node:fs';
import path from 'node:path';
import type { SimDesignaApi } from '../api/designa-api.ts';
import { SEC, stamp } from '../core/clock.ts';
import { chatJson, llmConfig, type LlmConfig } from './llm.ts';
import { currentLaneSession, type CaseContext, type Sop } from './guard.ts';
import { ACTIONS, catalogText, OUTCOMES, runTool, type ActionLogEntry, type Approver, type ToolEnv } from './tools.ts';
import { argLine, brief } from './context.ts';
import { plateLine, plateOptions, type PlateConfirmation } from './plates.ts';

const RULES_DIR = path.resolve(import.meta.dirname, '../../rules');
const USE_CASES = ['UC01', 'UC02', 'UC03', 'UC04', 'UC05'] as const;
const MAX_TURNS = 16;
const MAX_PER_TURN = 4;

export function loadSop(useCase: string): Sop {
  return JSON.parse(fs.readFileSync(path.join(RULES_DIR, `${useCase.toLowerCase()}.json`), 'utf8'));
}

const NO_SOP: Sop = { ruleId: 'NONE (call set_workflow first)', workflow: 'none', eligibility: '', actions: [], neverAllowed: [] };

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
  tokens: { prompt: number; cached: number; completion: number };
  error?: string;
}

export interface RunOptions {
  callId: string;
  caseRef: string;
  approver: Approver;
  trace?: (line: string) => void;
  cfg?: LlmConfig;
  /** What the caller confirmed about their plate (chat trigger). Omitted: not asked. */
  plate?: PlateConfirmation;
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

// ---------------------------------------------------------------- static system prompt (cacheable)

let SYSTEM: string | null = null;
export function systemPrompt(): string {
  if (SYSTEM) return SYSTEM;
  const workflows = USE_CASES.map((uc) => {
    const r = loadSop(uc);
    return `${uc} ${r.workflow}: ${r.eligibility}${r.routing ? ` Routing: ${JSON.stringify(r.routing)}` : ''}`;
  }).join('\n');
  SYSTEM = `You are the exception-handling agent for a DESIGNA parking facility. A customer is on the lane intercom.
Each turn you get the compact CASE STATE and choose the next action(s). Code runs them through a safety gate and appends one-line results to LOG.

WORKFLOWS (call set_workflow before any gated action):
${workflows}
Pick UC05 only if the caller dialled by mistake, asks for a person, lane evidence contradicts the station's configured lane, or the matter needs a manager decision (e.g. fee dispute). Otherwise pick the specific UC01-UC04 problem.

ACTIONS name(args) description:
${catalogText()}

RULES
- Base every conclusion on records in LOG; never guess ids, times, plates or amounts. Use the VEHICLE line: a plate the caller confirmed is reliable identity evidence alongside LPR.
- Never repeat a read with the same arguments; results already in LOG are current. If a search finds nothing, try at most one broader search (plateFuzzy, wider window), then treat it as not found.
- Collect the SOP requiredEvidence before acting; if it cannot be verified, escalate per the SOP instead of acting.
- Only SOP actions. Approval is built in: when the SOP needs OPERATOR/MANAGER approval, just call the action; the gate asks the right person. Never page staff merely to get an approval.
- If a gated action is BLOCKED or REFUSED, do not retry it the same way; adapt or escalate.
- If evidence supports a resolution the SOP allows, carry it through yourself (e.g. link payment, open barrier, close session).
- Page staff only when an SOP escalateWhen condition is met, an approval was refused, or the caller asks for a person (then page MANAGER_PRIMARY at once and stop automated handling).
- Never do anything in the SOP neverAllowed list. A barrier ACK is not proof of exit; close a session only with a passageId.
- Paging: delivery is not acknowledgement. Use wait + check_page; page the backup role if the SOP timer passes without acknowledgement (unless the page result says a person will join from the console).
- Events at the lane before the current vehicle's transaction belong to other cars; never act on their sessions.
- Talk only via tell_caller/ask_caller: short, plain, polite; never mention ids, tools or internal systems to the caller.
- Batch independent reads in one turn (max ${MAX_PER_TURN} actions). At most one gated action per turn. ask_caller and submit_resolution end the turn: put them last.
- Finish with submit_resolution exactly once; customerReply is the final message to the caller.

REPLY with JSON only, no prose: {"why":"<=15 words","do":[{"a":"<action>","p":{<args>}}]}`;
  return SYSTEM;
}

// ---------------------------------------------------------------- the case

interface DialogLine {
  who: 'C' | 'AI';
  text: string;
}

/** One intercom case. start() runs until the agent finishes or waits for the caller; callerSays() continues it. */
export class AgentCase {
  api: SimDesignaApi;
  o: CaseOptions;
  cfg: LlmConfig;
  tokens = { prompt: 0, cached: 0, completion: 0 };
  log: ActionLogEntry[] = []; // gated actions (audit + scoring)
  lines: string[] = []; // compact context log the model sees
  dialog: DialogLine[] = [];
  useCase = '?';
  triageReason = '';
  resolution: Resolution | null = null;
  steps = 0;
  error: string | undefined;
  pendingAsk: string | null = null; // the unanswered question, if the agent is waiting for the caller
  env: ToolEnv | null = null;
  stopped = false; // a staff member took over the call

  constructor(api: SimDesignaApi, o: CaseOptions) {
    this.api = api;
    this.o = o;
    this.cfg = o.cfg ?? llmConfig();
  }

  /** Stop the AI (staff took over). The current step finishes; nothing after it runs. */
  stop(): void {
    this.stopped = true;
  }

  private emit(e: AgentEvent): void {
    this.o.onEvent?.(e);
    const trace = this.o.trace;
    if (!trace) return;
    if (e.kind === 'triage') trace(`WORKFLOW -> ${e.useCase}: ${e.reason}`);
    else if (e.kind === 'thought') trace(`  AI: ${e.text.slice(0, 300)}`);
    else if (e.kind === 'tool') trace(`  -> ${e.name}(${argLine(e.args)})${e.gate ? ` [${e.gate}]` : ''}`);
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
    const call = this.api.getCall(this.o.callId).data;
    if (!call) return this.fail(`Call ${this.o.callId} not visible at ${this.api.now().local}`);
    const ctx: CaseContext = { useCase: 'UNSET', sop: NO_SOP, laneId: call.configuredLaneId, callId: call.callId, stationId: call.stationId, caseRef: this.o.caseRef };
    this.env = { api: this.api, ctx, approver: this.o.approver, log: this.log, waitedSec: 0, actionSeq: 0, liveStaff: this.o.liveStaff };
    for (const l of call.transcript) if (l.speaker === 'CALLER') this.dialog.push({ who: 'C', text: l.text });
    // Seed the log with what is happening on all lanes right now, so the first turn can classify and act.
    const from = stamp(this.api.now().ms - 3 * 60 * SEC, this.api.w.facility.tz).local.slice(11, 19);
    this.lines.push(`0 lane_now(all lanes since ${from}) => ${brief('get_lane_events', await runTool(this.env, 'get_lane_events', { from }))}`);
    await this.loop();
  }

  /** The caller said something: an answer to a question, or a new remark after the case was resolved. */
  async callerSays(text: string): Promise<void> {
    if (!this.env || this.stopped) return;
    this.api.advance(5 * SEC);
    const call = this.api.w.calls.find((c) => c.callId === this.o.callId);
    if (call) call.transcript.push({ offsetSec: Math.round((this.api.now().ms - call.startedAt.ms) / SEC), speaker: 'CALLER', text });
    this.dialog.push({ who: 'C', text });
    if (this.resolution) {
      this.lines.push('- caller spoke after your resolution: continue the case and submit_resolution again when done');
      this.resolution = null;
    }
    this.pendingAsk = null;
    this.error = undefined;
    await this.loop();
  }

  private fail(message: string): void {
    this.error = message;
    this.emit({ kind: 'error', message });
  }

  // ---------------------------------------------------------------- compact state

  private state(): string {
    const env = this.env!;
    const now = this.api.now();
    const cur = currentLaneSession(this.api, env.ctx.laneId);
    const plate = this.o.plate ?? { status: 'NOT_ASKED' as const, plate: null, options: plateOptions(this.api, env.ctx.laneId) };
    const { status: _s, version: _v, ...sop } = env.ctx.sop as Sop & { status?: string; version?: string };
    // Older lines are shortened; the latest ones stay in full.
    const n = this.lines.length;
    const log = this.lines.map((l, i) => (i < n - 6 && l.length > 260 ? l.slice(0, 260) + '...' : l.length > 1400 ? l.slice(0, 1400) + '...' : l));
    return [
      `NOW ${now.local.slice(11, 19)} ${this.api.w.meta.businessDate} | ${this.o.caseRef} call=${env.ctx.callId} station=${env.ctx.stationId} configuredLane=${env.ctx.laneId}`,
      `VEHICLE: ${plateLine(plate)}`,
      `LANE TXN: ${cur ? `current transaction at ${env.ctx.laneId} is session ${cur.sessionId} (since ${cur.since})` : `no session linked to the vehicle at ${env.ctx.laneId} yet`}`,
      `WORKFLOW: ${this.useCase === '?' ? 'not set' : `${this.useCase} SOP ${JSON.stringify(sop)}`}`,
      `DIALOG:\n${this.dialog.map((d) => `${d.who}: ${d.text}`).join('\n') || '(caller has not spoken)'}`,
      `LOG:\n${log.join('\n')}`,
      `waited ${env.waitedSec}s, turn ${this.steps + 1}/${MAX_TURNS}`,
    ].join('\n');
  }

  // ---------------------------------------------------------------- loop

  private async loop(): Promise<void> {
    let invalid = 0;
    let idle = 0;
    while (!this.stopped) {
      if (this.steps >= MAX_TURNS) return this.fail('No resolution within the turn limit.');
      this.steps++;
      let r;
      try {
        r = await chatJson(this.cfg, { system: systemPrompt(), user: this.state() });
      } catch (e) {
        return this.fail((e as Error).message);
      }
      this.tokens.prompt += r.usage.prompt;
      this.tokens.cached += r.usage.cached;
      this.tokens.completion += r.usage.completion;

      const steps = Array.isArray(r.json?.do) ? (r.json!.do as { a?: unknown; p?: unknown }[]) : null;
      if (!steps) {
        if (++invalid > 2) return this.fail('The model did not return valid actions.');
        this.lines.push(`- your last reply was not valid. Reply JSON only: {"why":"...","do":[{"a":"<action>","p":{...}}]}`);
        continue;
      }
      if (!steps.length) {
        if (++idle > 2) return this.fail('The model stopped without resolving the case.');
        this.lines.push('- you chose no action. Continue; finish with submit_resolution.');
        continue;
      }
      if (typeof r.json!.why === 'string' && r.json!.why.trim()) this.emit({ kind: 'thought', text: r.json!.why.trim() });
      if (await this.runSteps(steps.slice(0, MAX_PER_TURN))) return;
    }
  }

  /** Runs one turn's actions in order. Returns true when the turn ends the loop (question asked, resolved, stopped). */
  private async runSteps(steps: { a?: unknown; p?: unknown }[]): Promise<boolean> {
    const env = this.env!;
    for (const st of steps) {
      if (this.stopped) return true;
      const name = String(st.a ?? '');
      const p = st.p && typeof st.p === 'object' && !Array.isArray(st.p) ? (st.p as Record<string, unknown>) : {};
      const at = `${this.lines.length}`;
      if (!(name in ACTIONS)) {
        this.lines.push(`${at} ${name || '?'} => ERROR unknown action`);
        continue;
      }
      if (name === 'set_workflow') {
        const uc = String(p.uc ?? '').toUpperCase();
        if (!(USE_CASES as readonly string[]).includes(uc)) {
          this.lines.push(`${at} set_workflow(${argLine(p)}) => ERROR uc must be UC01-UC05`);
          continue;
        }
        this.useCase = uc;
        this.triageReason = String(p.reason ?? '');
        env.ctx = { ...env.ctx, useCase: uc, sop: loadSop(uc) };
        this.lines.push(`${at} set_workflow(${uc}) => SOP loaded (see WORKFLOW)`);
        this.emit({ kind: 'triage', useCase: uc, reason: this.triageReason });
        continue;
      }
      if (name === 'tell_caller' || name === 'ask_caller') {
        const text = String(p.message ?? p.question ?? '').trim();
        if (!text) continue;
        const asks = name === 'ask_caller';
        this.dialog.push({ who: 'AI', text });
        this.emit({ kind: 'say', text, expectsAnswer: asks });
        if (!asks) continue;
        if (this.o.interactiveCaller) {
          this.pendingAsk = text;
          return true;
        }
        this.lines.push(`${at} ask_caller => no answer (everything the caller said is in DIALOG)`);
        continue;
      }
      if (name === 'submit_resolution') {
        this.resolution = normalizeResolution(p);
        this.emit({ kind: 'resolution', resolution: this.resolution });
        return true;
      }
      const before = this.log.length;
      const out = await runTool(env, name, p);
      const gate = this.log.length > before ? this.log[this.log.length - 1].gate : undefined;
      this.emit({ kind: 'tool', name, args: p, gate, output: out });
      let line = brief(name, out);
      if (gate === 'BLOCKED' && this.useCase === '?') line += ' (call set_workflow first)';
      this.lines.push(`${at} ${name}(${argLine(p)}) => ${line}`);
      // A blocked or refused action invalidates the rest of this turn's plan.
      if (gate === 'BLOCKED' || gate === 'REFUSED') return false;
    }
    return false;
  }
}

function normalizeResolution(p: Record<string, unknown>): Resolution {
  const out = (p.outcomes && typeof p.outcomes === 'object' ? p.outcomes : {}) as Record<string, string>;
  return {
    classification: String(p.classification ?? 'UNSPECIFIED'),
    summary: String(p.summary ?? ''),
    evidenceIds: Array.isArray(p.evidenceIds) ? p.evidenceIds.map(String) : [],
    escalated: p.escalated === true || p.escalated === 'true',
    ...(p.escalatedTo ? { escalatedTo: String(p.escalatedTo) } : {}),
    customerReply: String(p.customerReply ?? ''),
    outcomes: Object.fromEntries(Object.keys(OUTCOMES).map((k) => [k, String(out[k] ?? '')])) as Resolution['outcomes'],
  };
}

/** Non-interactive run (CLI and eval): the caller's words come from the call transcript only. */
export async function handleCall(api: SimDesignaApi, o: RunOptions): Promise<CaseResult> {
  const c = new AgentCase(api, o);
  await c.start();
  return c.result();
}
