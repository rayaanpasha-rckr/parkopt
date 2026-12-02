// The tools the model can call. Read tools run freely; action tools go through the gate (guard.ts),
// which may block them or ask a human for approval first.

import type { SimDesignaApi } from '../api/designa-api.ts';
import { localToMs, SEC } from '../core/clock.ts';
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
  return s; // the agent context (context.ts) summarizes this before the model sees it
}

// ---------------------------------------------------------------- action catalog
// The model sees this compact list (not JSON schemas) in its static system prompt.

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

/** name -> "args | what it does". Times are HH:MM[:SS] local; money is cents. ? = optional. */
export const ACTIONS: Record<string, string> = {
  // control
  set_workflow: 'uc,reason | pick UC01-UC05; loads its SOP. Required before any gated action. Can be changed later.',
  // reads (free)
  get_lane_events: 'laneId,from?,to?,type? | lane events (presence, LPR, ticket, payment, barrier, prompts, passages). Default last 5 min',
  find_sessions: 'sessionId?,plate?,plateFuzzy?,carrierIdSuffix?,status?,laneId?,enteredFrom?,enteredTo? | parking sessions as of now',
  get_lpr_reads: 'laneId?,plate?,plateFuzzy?,sessionId?,from?,to?,minConfidence? | plate reads with confidence, candidates, vehicle, image caption',
  find_payments: 'sessionId?,laneId?,from?,to? | card payments: processor status + whether PARCS posted them',
  get_payment_status: 'processorRef | query processor by original reference',
  quote_fee: 'sessionId | fee, paid, due now',
  get_contract_right: 'credentialId?|plate? | Contract Parker rights (authoritative) + lane cache copy',
  get_device_state: 'laneId | device states on a lane',
  get_staff: ' | staff, roles, on shift now',
  check_page: 'pageId | page delivery + acknowledgement (delivered != acknowledged)',
  wait: 'seconds | let time pass, max 120 per call, 600 per case',
  // actions (safety-gated; approval is requested automatically when the SOP needs it)
  open_barrier: 'laneId,sessionId,reason | exits need session PAID',
  request_payment: 'laneId,sessionId,amountCents | card reader charge; blocked if a payment is captured/pending',
  link_payment: 'processorRef,sessionId | post a captured payment to a session',
  close_session: 'sessionId,laneId,passageId | after an observed passage (passageId from barrier result or VEHICLE_PASSAGE)',
  reset_antipassback: 'credentialId,reason | set anti-passback NEUTRAL',
  resync_lane_cache: 'credentialId | push Contract Parker right to the lane cache',
  page_staff: 'role,message | role: MANAGER_PRIMARY|MANAGER_BACKUP|ACCOUNT_TEAM|FINANCE|SITE_AUTHORITY; message = handoff packet (lane, call, evidence ids, proposed action, authority needed)',
  record_case_action: `action,target,note | action: ${CASE_ACTIONS.join('|')}`,
  // caller
  tell_caller: 'message | say something, no answer expected',
  ask_caller: 'question | ask and wait for the answer (ends your turn)',
  // finish
  submit_resolution: `classification,summary,evidenceIds[],escalated,escalatedTo,customerReply,outcomes{${Object.entries(OUTCOMES).map(([k, v]) => `${k}:${v.join('|')}`).join('; ')}} | finish the case (ends your turn)`,
};

export const catalogText = () => Object.entries(ACTIONS).map(([n, d]) => `${n}(${d.replace(' | ', ') ')}`).join('\n');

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
