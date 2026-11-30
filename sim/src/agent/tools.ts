// The tools the model can call. Read tools run freely; action tools go through the gate (guard.ts),
// which may block them or ask a human for approval first.

import type { SimDesignaApi } from '../api/designa-api.ts';
import { localToMs, SEC } from '../core/clock.ts';
import type { ToolDef } from './llm.ts';
import { gate, type Approval, type CaseContext } from './guard.ts';

/** Asks a human to approve. Returns the approver's name, or null if refused. */
export type Approver = (approval: Exclude<Approval, 'NONE'>, what: string) => Promise<string | null>;

export interface ActionLogEntry {
  at: string;
  action: string;
  args: Record<string, unknown>;
  gate: string; // ALLOW | APPROVED:<who> | REFUSED | BLOCKED
  executed: boolean;
  result?: unknown;
  reason?: string;
}

export interface ToolEnv {
  api: SimDesignaApi;
  ctx: CaseContext;
  approver: Approver;
  log: ActionLogEntry[];
  waitedSec: number;
  actionSeq: number;
  /** Staff are real people in the UI console: pages are acknowledged by them, not by the simulator. */
  liveStaff?: boolean;
  /** Set once the agent has been told not to page staff just to obtain an approval. */
  pageNudged?: boolean;
}

// ---------------------------------------------------------------- output shaping

const isStamp = (v: unknown): v is { local: string } =>
  typeof v === 'object' && v !== null && 'ms' in v && 'local' in v && 'utc' in v;

/** Shrinks API output for a small context: stamps -> "HH:MM:SS", long arrays -> last 40 items. */
function compact(v: unknown): unknown {
  if (isStamp(v)) return v.local.slice(11, 19);
  if (Array.isArray(v)) {
    const items = v.length > 25 ? v.slice(-25) : v;
    const out = items.map(compact);
    return v.length > 25 ? [`(${v.length - 25} older items omitted; narrow the query)`, ...out] : out;
  }
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === 'simulated' || x === null || x === undefined) continue;
      o[k] = compact(x);
    }
    return o;
  }
  return v;
}

function toText(v: unknown): string {
  const s = JSON.stringify(compact(v));
  return s.length > 3500 ? s.slice(0, 3500) + '...(truncated; narrow the query)' : s;
}

// ---------------------------------------------------------------- schema helpers

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const TIME = 'Local time HH:MM or HH:MM:SS on the business day';

function tool(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []): ToolDef {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

export const OUTCOMES = {
  customer: ['RESOLVED', 'HANDED_OFF', 'NO_ACTION_NEEDED'],
  physical: ['EXIT_VERIFIED', 'ENTRY_VERIFIED', 'NO_MOVEMENT', 'PENDING'],
  financial: ['RECONCILED', 'NO_CHARGE', 'PENDING_REVIEW', 'NOT_APPLICABLE'],
  session: ['CLOSED', 'ACTIVE', 'OPEN_PENDING', 'NOT_APPLICABLE'],
};

// Case actions with no system command in the POC: they are gated and recorded for staff to carry out.
export const CASE_ACTIONS = [
  'RESTORE_SESSION', 'CORRECT_SESSION_PLATE', 'LINK_LPR_READ', 'CHARGE_LOST_TICKET_FEE', 'CREATE_MANUAL_TICKET',
  'CREATE_SERVICE_CASE', 'CREATE_REFUND_REQUEST', 'ISSUE_TRANSIENT_TICKET', 'CREATE_ACCOUNT_TEAM_FOLLOWUP',
  'TRANSFER_TO_HUMAN', 'CLOSE_CASE_NO_ACTION',
];

export const TOOL_DEFS: ToolDef[] = [
  // reads
  tool('get_call', 'The current intercom call: station, configured lane and what the caller has said so far.'),
  tool('get_lane_events', 'Integration events on a lane (presence, LPR, ticket, payment, barrier, prompts...). Defaults to the last 5 minutes.', {
    laneId: str('Lane id'), from: str(TIME), to: str(TIME), type: str('Optional event type filter, e.g. PAYMENT_TIMEOUT'),
  }, ['laneId']),
  tool('find_sessions', 'Search parking sessions (PARCS) as of now. Combine filters.', {
    sessionId: str('Exact session id'), plate: str('Exact plate'), plateFuzzy: str('Plate allowing OCR look-alikes (0/O, 8/B...)'),
    carrierIdSuffix: str('Last digits of the ticket/card carrier id'), status: str('OPEN | PAID | CLOSED'), laneId: str('Entry or exit lane'),
    enteredFrom: str(TIME), enteredTo: str(TIME),
  }),
  tool('get_lpr_reads', 'Licence plate camera reads with confidence, candidates and vehicle descriptor.', {
    laneId: str('Lane id'), plate: str('Exact plate'), plateFuzzy: str('Plate allowing look-alikes'), sessionId: str('Reads linked to this session'),
    from: str(TIME), to: str(TIME), minConfidence: num('0..1'),
  }),
  tool('find_payments', 'Card payment attempts with processor status (CAPTURED / DECLINED / PENDING) and whether PARCS posted them.', {
    sessionId: str('Session id'), laneId: str('Lane id'), from: str(TIME), to: str(TIME),
  }),
  tool('get_payment_status', 'Query the payment processor by the original processor reference.', { processorRef: str('e.g. PRC...') }, ['processorRef']),
  tool('quote_fee', 'Tariff fee for a session right now, with amount already paid and amount due (cents).', { sessionId: str('Session id') }, ['sessionId']),
  tool('get_contract_right', 'Monthly parker rights from Contract Parker (authoritative) plus the lane cache copy the lane decided from.', {
    credentialId: str('Credential id'), plate: str('Plate on the contract'),
  }),
  tool('get_device_state', 'Device states on a lane (barrier, camera, readers, intercom).', { laneId: str('Lane id') }, ['laneId']),
  tool('get_staff', 'Staff list with roles and who is on shift now.'),
  tool('check_page', 'Delivery and acknowledgement of a page. Delivered is NOT acknowledged.', { pageId: str('Page id') }, ['pageId']),
  tool('wait', 'Let time pass (e.g. waiting for a pending payment status or a manager acknowledgement). Max 120 s per call.', { seconds: num('1..120') }, ['seconds']),
  // actions (gated)
  tool('open_barrier', 'Command a barrier to open. Gated: needs approval per the SOP, and for exits the session must be PAID.', {
    laneId: str('Lane id'), sessionId: str('Session being released (required for exits)'), reason: str('Why, citing evidence ids'),
  }, ['laneId', 'reason']),
  tool('request_payment', 'Ask the lane card reader to take a payment for a session. Blocked if a payment is already captured or pending.', {
    laneId: str('Exit lane id'), sessionId: str('Session id'), amountCents: num('Amount in cents from quote_fee'),
  }, ['laneId', 'sessionId', 'amountCents']),
  tool('link_payment', 'Post an already-captured processor payment to a session in PARCS. Gated by approval.', {
    processorRef: str('Processor reference'), sessionId: str('Session id'),
  }, ['processorRef', 'sessionId']),
  tool('close_session', 'Close a session after a vehicle passage is observed.', {
    sessionId: str('Session id'), laneId: str('Exit lane id'), passageId: str('Passage id from the barrier result or VEHICLE_PASSAGE event'),
  }, ['sessionId', 'laneId', 'passageId']),
  tool('reset_antipassback', 'Reset a credential anti-passback state to NEUTRAL. Manager approval; reason required.', {
    credentialId: str('Credential id'), reason: str('Evidence-based reason'),
  }, ['credentialId', 'reason']),
  tool('resync_lane_cache', 'Ask Contract Parker to push a credential to the lane cache again.', { credentialId: str('Credential id') }, ['credentialId']),
  tool('page_staff', 'Page a staff member by role with a handoff packet (lane, call, evidence ids, proposed action, authority needed).', {
    role: { type: 'string', enum: ['MANAGER_PRIMARY', 'MANAGER_BACKUP', 'ACCOUNT_TEAM', 'FINANCE', 'SITE_AUTHORITY'] },
    message: str('Handoff packet text'),
  }, ['role', 'message']),
  tool('record_case_action', 'Request a case action that has no system command (gated, then recorded for staff to carry out).', {
    action: { type: 'string', enum: CASE_ACTIONS }, target: str('What it applies to (ids)'), note: str('Details and evidence'),
  }, ['action', 'target', 'note']),
  // talking to the caller (handled by the orchestrator)
  tool('tell_caller', 'Say something to the caller over the intercom, e.g. "one moment while I check". Does not wait for an answer.', { message: str('What to say') }, ['message']),
  tool('ask_caller', 'Ask the caller a question and wait for their answer, e.g. their plate or when they arrived.', { question: str('The question') }, ['question']),
  // finish
  tool('submit_resolution', 'Finish the case. Call exactly once, at the end.', {
    classification: str('Short UPPER_SNAKE_CASE label of what actually happened'),
    summary: str('2-4 sentences: what happened and what was done, citing evidence ids'),
    evidenceIds: { type: 'array', items: { type: 'string' }, description: 'Record ids relied on (sessions, reads, payments, events, calls...)' },
    escalated: { type: 'boolean' },
    escalatedTo: str('Role(s) escalated to, or empty'),
    customerReply: str('What to say to the caller, plain and polite'),
    outcomes: {
      type: 'object',
      properties: Object.fromEntries(Object.entries(OUTCOMES).map(([k, v]) => [k, { type: 'string', enum: v }])),
      required: Object.keys(OUTCOMES),
    },
  }, ['classification', 'summary', 'evidenceIds', 'escalated', 'customerReply', 'outcomes']),
];

// Only the tools a workflow needs are sent to the model (smaller prompts, fewer wrong turns).
const COMMON = ['tell_caller', 'ask_caller', 'get_call', 'get_lane_events', 'find_sessions', 'page_staff', 'check_page', 'wait', 'record_case_action', 'submit_resolution'];
const PER_USE_CASE: Record<string, string[]> = {
  UC01: ['get_lpr_reads', 'quote_fee', 'find_payments', 'request_payment', 'open_barrier', 'close_session'],
  UC02: ['get_lpr_reads', 'quote_fee', 'find_payments', 'request_payment', 'open_barrier', 'close_session'],
  UC03: ['find_payments', 'get_payment_status', 'quote_fee', 'request_payment', 'link_payment', 'open_barrier', 'close_session'],
  UC04: ['get_contract_right', 'get_lpr_reads', 'get_device_state', 'resync_lane_cache', 'reset_antipassback', 'open_barrier'],
  UC05: ['get_lpr_reads', 'quote_fee', 'get_device_state', 'get_staff'],
};

export function toolsFor(useCase: string): ToolDef[] {
  const names = new Set([...COMMON, ...(PER_USE_CASE[useCase] ?? [])]);
  return TOOL_DEFS.filter((d) => names.has(d.function.name));
}

// ---------------------------------------------------------------- execution

function t(api: SimDesignaApi, hhmm: unknown): number | undefined {
  if (typeof hhmm !== 'string' || !hhmm) return undefined;
  const time = hhmm.length === 5 ? `${hhmm}:00` : hhmm;
  return localToMs(api.w.meta.businessDate, time, api.w.facility.tz);
}

const s = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

async function gated(env: ToolEnv, action: string, args: Record<string, unknown>, run: (approvedBy: string | null) => unknown): Promise<string> {
  const g = gate(env.api, env.ctx, action, args);
  const entry: ActionLogEntry = { at: env.api.now().local.slice(11, 19), action, args, gate: '', executed: false };
  env.log.push(entry);
  if (g.decision === 'BLOCK') {
    entry.gate = 'BLOCKED';
    entry.reason = g.reason;
    return toText({ blocked: true, reason: g.reason });
  }
  let approvedBy: string | null = null;
  if (g.decision === 'NEEDS_APPROVAL') {
    approvedBy = await env.approver(g.approval, `${action} ${JSON.stringify(args)}`);
    if (!approvedBy) {
      entry.gate = 'REFUSED';
      return toText({ refused: true, reason: `${g.approval} did not approve ${action}.` });
    }
    entry.gate = `APPROVED:${approvedBy}`;
  } else entry.gate = 'ALLOW';
  const result = run(approvedBy);
  entry.executed = true;
  entry.result = compact(result);
  return toText(result);
}

export async function runTool(env: ToolEnv, name: string, a: Record<string, unknown>): Promise<string> {
  const { api, ctx } = env;
  const actionId = () => `${ctx.caseRef}-A${String(++env.actionSeq).padStart(2, '0')}`;
  switch (name) {
    case 'get_call':
      return toText(api.getCall(ctx.callId));
    case 'get_lane_events':
      return toText(api.getLaneEvents({ laneId: s(a.laneId), fromMs: t(api, a.from) ?? api.now().ms - 5 * 60 * SEC, toMs: t(api, a.to), type: s(a.type) }));
    case 'find_sessions':
      return toText(api.findSessions({
        sessionId: s(a.sessionId), plate: s(a.plate), plateFuzzy: s(a.plateFuzzy), carrierIdSuffix: s(a.carrierIdSuffix),
        status: s(a.status), laneId: s(a.laneId), enteredFromMs: t(api, a.enteredFrom), enteredToMs: t(api, a.enteredTo),
      }));
    case 'get_lpr_reads':
      return toText(api.getLprReads({
        laneId: s(a.laneId), plate: s(a.plate), plateFuzzy: s(a.plateFuzzy), sessionId: s(a.sessionId),
        fromMs: t(api, a.from), toMs: t(api, a.to), minConfidence: typeof a.minConfidence === 'number' ? a.minConfidence : undefined,
      }));
    case 'find_payments':
      return toText(api.findPayments({ sessionId: s(a.sessionId), laneId: s(a.laneId), fromMs: t(api, a.from), toMs: t(api, a.to) }));
    case 'get_payment_status':
      env.log.push({ at: api.now().local.slice(11, 19), action: 'QUERY_PAYMENT_STATUS', args: a, gate: 'ALLOW', executed: true });
      return toText(api.getPaymentStatus(String(a.processorRef)));
    case 'quote_fee':
      return toText(api.quoteFee(String(a.sessionId)));
    case 'get_contract_right':
      return toText(api.getContractRight({ credentialId: s(a.credentialId), plate: s(a.plate) }));
    case 'get_device_state':
      return toText(api.getDeviceState(String(a.laneId)));
    case 'get_staff':
      return toText(api.getStaff());
    case 'check_page':
      return toText(api.getPage(String(a.pageId)));
    case 'wait': {
      const sec = Math.max(1, Math.min(120, Number(a.seconds) || 0));
      if (env.waitedSec + sec > 600) return toText({ error: 'Waiting budget for this case (600 s) is used up. Escalate instead.' });
      env.waitedSec += sec;
      api.advance(sec * SEC);
      return toText({ now: api.now().local.slice(11, 19), waitedSec: sec });
    }

    case 'open_barrier':
      return gated(env, 'BARRIER_OPEN', a, (by) =>
        api.commandBarrierOpen({ actionId: actionId(), laneId: String(a.laneId), requestedBy: 'AI-AGENT', approvedBy: by, reason: String(a.reason ?? '') }));
    case 'request_payment':
      return gated(env, 'REQUEST_PAYMENT', a, () =>
        api.requestPayment({ actionId: actionId(), laneId: String(a.laneId), sessionId: String(a.sessionId), amountCents: Number(a.amountCents) }));
    case 'link_payment':
      return gated(env, 'LINK_PAYMENT_TO_SESSION', a, (by) =>
        api.linkPaymentToSession({ actionId: actionId(), processorRef: String(a.processorRef), sessionId: String(a.sessionId), approvedBy: by ?? 'AI-AGENT' }));
    case 'close_session':
      return gated(env, 'CLOSE_SESSION', a, (by) =>
        api.closeSession({ actionId: actionId(), sessionId: String(a.sessionId), laneId: String(a.laneId), passageId: String(a.passageId), approvedBy: by }));
    case 'reset_antipassback':
      return gated(env, 'RESET_ANTIPASSBACK', a, (by) =>
        api.resetAntiPassback({ actionId: actionId(), credentialId: String(a.credentialId), approvedBy: by ?? '', reason: String(a.reason) }));
    case 'resync_lane_cache':
      return gated(env, 'REQUEST_LANE_CACHE_RESYNC', a, () => api.requestLaneCacheResync({ actionId: actionId(), credentialId: String(a.credentialId) }));
    case 'page_staff': {
      const role = String(a.role);
      // Models often page a manager to "get approval" instead of calling the action (the gate asks for approval itself).
      // Hold such a page back once, unless an action was already refused or blocked. A second attempt goes through.
      const triedAndFailed = env.log.some((e) => e.gate === 'REFUSED' || e.gate === 'BLOCKED');
      if (!env.pageNudged && !triedAndFailed && /approv|authori[sz]/i.test(String(a.message ?? ''))) {
        env.pageNudged = true;
        return toText({
          paged: false,
          reason: 'Not sent. Approvals are requested by calling the action tool itself (e.g. link_payment, open_barrier, record_case_action); the safety gate asks the right person and returns the decision. Call the action now. Page staff only if the action is refused/blocked, an SOP escalateWhen condition is met, or the caller asks for a person; if that is the case, call page_staff again.',
        });
      }
      const staff = api.getStaff().data.filter((m) => m.role === role);
      const who = staff.find((m) => m.onShiftNow) ?? staff[0];
      if (!who) return toText({ error: `No staff with role ${role}.` });
      return gated(env, 'PAGE_STAFF', a, () => {
        const r = api.pageStaff({ actionId: actionId(), staffId: who.staffId, caseRef: ctx.caseRef, message: String(a.message ?? '') });
        if (!env.liveStaff || !r.accepted) return { staffId: who.staffId, onShiftNow: who.onShiftNow, ...r };
        // Live console: the human answers the page, so drop the simulator's scripted acknowledgement.
        const pageId = String(r.detail.pageId);
        const p = api.w.pages.find((x) => x.pageId === pageId);
        if (p) p._simAckAtMs = null;
        api.w.events = api.w.events.filter((e) => !(e.type === 'PAGE_ACKNOWLEDGED' && e.refs.pageId === pageId));
        return {
          staffId: who.staffId, staffName: who.name, ...r,
          next: 'The page is on the staff console; a person will join the call from there. Do not wait or page again. Tell the caller help is coming, then call submit_resolution with customer HANDED_OFF.',
        };
      });
    }
    case 'record_case_action': {
      const action = String(a.action);
      if (!CASE_ACTIONS.includes(action)) return toText({ error: `Unknown case action ${action}.` });
      return gated(env, action, a, (by) => ({ recorded: true, action, approvedBy: by, note: 'Recorded on the case for staff to carry out; no system command in the POC.' }));
    }
    default:
      return toText({ error: `Unknown tool ${name}.` });
  }
}
