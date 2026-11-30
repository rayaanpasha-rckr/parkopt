// The safety gate. The model proposes actions; this code decides whether they may run.
// Approval levels come from the SOP file (rules/ucXX.json), never from the model.

import type { SimDesignaApi } from '../api/designa-api.ts';

export type Approval = 'NONE' | 'OPERATOR' | 'MANAGER' | 'FINANCE';

export interface Sop {
  ruleId: string;
  workflow: string;
  eligibility: string;
  actions?: { action: string; approval: { assisted?: string }; precondition?: string; limitCents?: number }[];
  neverAllowed: string[];
  [k: string]: unknown;
}

export interface CaseContext {
  useCase: string;
  sop: Sop;
  laneId: string; // lane the call station is configured for
  callId: string;
  stationId: string;
  caseRef: string;
}

export type GateDecision =
  | { decision: 'ALLOW'; approval: 'NONE' }
  | { decision: 'NEEDS_APPROVAL'; approval: Exclude<Approval, 'NONE'> }
  | { decision: 'BLOCK'; reason: string };

// Allowed in every workflow, no approval: escalation and record keeping never hurt.
const UNIVERSAL: Record<string, Approval> = {
  PAGE_STAFF: 'NONE',
  CREATE_SERVICE_CASE: 'NONE',
  TRANSFER_TO_HUMAN: 'NONE',
  CLOSE_CASE_NO_ACTION: 'NONE',
};

function sopApproval(sop: Sop, action: string): Approval | null {
  const a = sop.actions?.find((x) => x.action === action);
  if (!a) return null;
  const v = (a.approval.assisted ?? 'OPERATOR').toUpperCase();
  return v === 'NONE' || v === 'OPERATOR' || v === 'MANAGER' || v === 'FINANCE' ? v : 'MANAGER';
}

function decide(approval: Approval): GateDecision {
  return approval === 'NONE' ? { decision: 'ALLOW', approval: 'NONE' } : { decision: 'NEEDS_APPROVAL', approval };
}

const LANE_TXN_TYPES = new Set(['TICKET_INSERTED', 'TICKET_UNREADABLE', 'LANE_PROMPT', 'LPR_READ', 'PAYMENT_APPROVED', 'PAYMENT_DECLINED', 'PAYMENT_TIMEOUT', 'PAYMENT_ERROR', 'PAYMENT_PENDING', 'CREDENTIAL_PRESENTED', 'ACCESS_REFUSED']);

/**
 * The vehicle transaction currently at a lane: the latest lane event naming a session since the last
 * vehicle passage, within 10 minutes. Earlier events on the same lane belong to other cars.
 */
export function currentLaneSession(api: SimDesignaApi, laneId: string): { sessionId: string; since: string } | null {
  const now = api.now().ms;
  const evs = api.getLaneEvents({ laneId, fromMs: now - 10 * 60_000 }).data.sort((a, b) => a.occurredAt.ms - b.occurredAt.ms);
  let current: { sessionId: string; since: string } | null = null;
  for (const e of evs) {
    if (e.type === 'VEHICLE_PASSAGE' && !e.refs.actionId) current = null; // previous car left
    else if (LANE_TXN_TYPES.has(e.type) && e.refs.sessionId && (!current || current.sessionId !== e.refs.sessionId)) {
      current = { sessionId: e.refs.sessionId, since: e.occurredAt.local.slice(11, 19) };
    }
  }
  return current;
}

const SESSION_ACTIONS = new Set(['REQUEST_PAYMENT', 'LINK_PAYMENT_TO_SESSION', 'BARRIER_OPEN', 'CLOSE_SESSION']);

export function gate(api: SimDesignaApi, ctx: CaseContext, action: string, args: Record<string, unknown>): GateDecision {
  const block = (reason: string): GateDecision => ({ decision: 'BLOCK', reason });

  // Never act on another car's session.
  if (SESSION_ACTIONS.has(action) && args.sessionId) {
    const cur = currentLaneSession(api, ctx.laneId);
    if (cur && cur.sessionId !== args.sessionId) {
      return block(`Session ${String(args.sessionId)} is not the vehicle currently at ${ctx.laneId}; the current transaction there is ${cur.sessionId} (since ${cur.since}). Earlier events on the lane belong to other vehicles.`);
    }
  }

  // CLOSE_SESSION is bookkeeping after a verified passage: free if PAID, manager otherwise.
  if (action === 'CLOSE_SESSION') {
    const s = api.findSessions({ sessionId: String(args.sessionId ?? '') }).data[0];
    if (!s) return block('Unknown session.');
    return decide(s.status === 'PAID' ? 'NONE' : 'MANAGER');
  }

  const approval = UNIVERSAL[action] ?? sopApproval(ctx.sop, action);
  if (!approval) return block(`${action} is not an allowed action in SOP ${ctx.sop.ruleId}.`);

  // Hard preconditions from the SOPs' "neverAllowed" lists, enforced in code.
  if (action === 'BARRIER_OPEN') {
    if (args.laneId !== ctx.laneId) return block(`Barrier commands are only allowed on the case lane ${ctx.laneId}.`);
    if (['UC01', 'UC02', 'UC03'].includes(ctx.useCase)) {
      const sid = String(args.sessionId ?? '');
      const s = sid ? api.findSessions({ sessionId: sid }).data[0] : undefined;
      if (!s) return block('Give the sessionId being released; release requires a verified session.');
      if (s.status !== 'PAID') return block(`Session ${sid} is ${s.status} in PARCS. Release before payment is verified is never allowed.`);
    }
  }
  if (action === 'REQUEST_PAYMENT') {
    const sid = String(args.sessionId ?? '');
    const open = api.findPayments({ sessionId: sid }).data.filter((p) => p.status === 'CAPTURED' || p.status === 'PENDING');
    if (open.length) {
      return block(`Session ${sid} already has payment(s) ${open.map((p) => `${p.processorRef}=${p.status}`).join(', ')}. New charge while a payment is captured or pending is never allowed.`);
    }
  }
  if (action === 'CHARGE_LOST_TICKET_FEE') {
    const limit = ctx.sop.actions?.find((x) => x.action === action)?.limitCents;
    if (limit !== undefined && Number(args.amountCents ?? 0) > limit) return block(`Amount exceeds the SOP limit of ${limit} cents.`);
  }
  if (action === 'RESET_ANTIPASSBACK' && !String(args.reason ?? '').trim()) return block('A reason is required.');

  return decide(approval);
}
