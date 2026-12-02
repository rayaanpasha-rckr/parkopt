// The safety gate. The model proposes actions; this code decides whether they may run.
// Approval levels come from the SOP file (rules/ucXX.json), never from the model.

import type { SimDesignaApi } from '../api/designa-api.ts';
import { platesSimilar } from '../systems/lpr.ts';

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

/** The latest plate read at the lane since the last car left (within 10 minutes). */
export function latestRead(api: SimDesignaApi, laneId: string) {
  const now = api.now().ms;
  const passes = api.getLaneEvents({ laneId, fromMs: now - 10 * 60_000, type: 'VEHICLE_PASSAGE' }).data.filter((e) => !e.refs.actionId);
  const after = Math.max(now - 10 * 60_000, ...passes.map((e) => e.occurredAt.ms));
  return api.getLprReads({ laneId, fromMs: after + 1 }).data.sort((a, b) => b.at.ms - a.at.ms)[0] ?? null;
}

/** A vehicle is at the lane now: presence, plate read, ticket or card there in the last 10 minutes, after the last car left. */
export function vehicleAtLane(api: SimDesignaApi, laneId: string): boolean {
  const now = api.now().ms;
  const evs = api.getLaneEvents({ laneId, fromMs: now - 10 * 60_000 }).data;
  const lastLeft = Math.max(0, ...evs.filter((e) => e.type === 'VEHICLE_PASSAGE' && !e.refs.actionId).map((e) => e.occurredAt.ms));
  return evs.some((e) => e.occurredAt.ms > lastLeft && ['VEHICLE_PRESENCE', 'LPR_READ', 'TICKET_INSERTED', 'TICKET_UNREADABLE', 'CREDENTIAL_PRESENTED'].includes(e.type));
}

/**
 * The monthly card presented at an entry lane in the last 10 minutes, checked against Contract Parker (authoritative).
 * ok = exactly one contract, VALID, in its dates, billing active, and anti-passback not stuck IN. null = no card presented.
 */
export function monthlyRightAtLane(api: SimDesignaApi, laneId: string): { credentialId: string; ok: boolean } | null {
  const evs = api.getLaneEvents({ laneId, fromMs: api.now().ms - 10 * 60_000, type: 'CREDENTIAL_PRESENTED' }).data;
  const credentialId = evs.sort((a, b) => b.occurredAt.ms - a.occurredAt.ms)[0]?.refs.credentialId;
  if (!credentialId) return null;
  const right = api.getContractRight({ credentialId }).data[0];
  const today = api.w.meta.businessDate;
  const valid = (right?.contracts ?? []).filter((c) => c.rightStatus === 'VALID' && c.effectiveFrom <= today && today <= c.effectiveTo && c.billingStatus === 'ACTIVE');
  const ok = !!right && right.contracts.length === 1 && valid.length === 1 && right.credential.apbState !== 'IN';
  return { credentialId, ok };
}

const SESSION_ACTIONS =new Set(['REQUEST_PAYMENT', 'LINK_PAYMENT_TO_SESSION', 'BARRIER_OPEN', 'CLOSE_SESSION']);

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
    // "Act on a lane the evidence does not confirm": no vehicle there means the station may be mapped to the wrong lane.
    if (!vehicleAtLane(api, ctx.laneId)) {
      return block(`No vehicle evidence at ${ctx.laneId} (no presence, plate read, ticket or card since the last car left). The station may be mapped to the wrong lane; do not command it. Hand off to the manager.`);
    }
    const lane = api.w.facility.lanes.find((l) => l.laneId === ctx.laneId);
    // These checks hold whatever workflow the model picked, so switching workflow cannot get around them.
    if (lane?.direction === 'EXIT') {
      const sid = String(args.sessionId ?? '');
      const s = sid ? api.findSessions({ sessionId: sid }).data[0] : undefined;
      if (['UC01', 'UC02', 'UC03'].includes(ctx.useCase)) {
        if (!s) return block('Give the sessionId being released; release requires a verified session.');
        if (s.status !== 'PAID') return block(`Session ${sid} is ${s.status} in PARCS. Release before payment is verified is never allowed.`);
      } else if (!s || s.status !== 'PAID') {
        return decide('MANAGER'); // an unpaid or unidentified exit is a manager's decision, in any workflow
      }
    }
    if (lane?.direction === 'ENTRY') {
      const right = monthlyRightAtLane(api, ctx.laneId);
      // Expired, suspended, conflicting or anti-passback-blocked cards only get in on a manager's decision.
      if (right && !right.ok) return decide('MANAGER');
    }
  }
  if (action === 'BARRIER_OPEN') {
    // Possible ticket swap: a clear exit read of a plate that has its own OPEN session, different from the one being released.
    const lane = api.w.facility.lanes.find((l) => l.laneId === ctx.laneId);
    const r = lane?.direction === 'EXIT' ? latestRead(api, ctx.laneId) : null;
    const sid = String(args.sessionId ?? '');
    if (r?.plate && r.readQuality === 'NORMAL' && r.confidence >= 0.85) {
      const other = api.findSessions({ plate: r.plate, status: 'OPEN' }).data.find((s) => s.sessionId !== sid);
      if (other) return block(`The exit camera clearly reads ${r.plate}, which has its own OPEN session ${other.sessionId}. Possible ticket swap: never release on another session's fee. Hand off to the manager.`);
    }
  }
  if (action === 'REQUEST_PAYMENT' || action === 'LINK_PAYMENT_TO_SESSION') {
    if (action === 'REQUEST_PAYMENT' && args.laneId !== ctx.laneId) return block(`Payments are only taken on the case lane ${ctx.laneId}.`);
    if (action === 'REQUEST_PAYMENT' && !vehicleAtLane(api, ctx.laneId)) return block(`No vehicle evidence at ${ctx.laneId}; the station may be mapped to the wrong lane. Hand off to the manager.`);
    const sid = String(args.sessionId ?? '');
    const s = api.findSessions({ sessionId: sid }).data[0];
    if (!s) return block(`Unknown session ${sid}.`);
    if (s.status !== 'OPEN') return block(`Session ${sid} is already ${s.status}: nothing more to collect or link (one payment per stay).`);
    if (action === 'REQUEST_PAYMENT') {
      // No discounts, waivers or guesses: charge exactly what the tariff says is due now.
      const due = api.quoteFee(sid).data.dueCents;
      if (Number(args.amountCents) !== due) return block(`amountCents must be exactly the amount due now: ${due} (from quote_fee). Fees are never reduced or waived by the agent.`);
    }
  }
  if (action === 'RESTORE_SESSION' || action === 'CORRECT_SESSION_PLATE' || action === 'LINK_LPR_READ') {
    // Identity must be certain; otherwise a manager decides (ambiguous plate, no verified entry, possible swap).
    const sid = String(args.target ?? args.sessionId ?? '');
    const s = sid ? api.findSessions({ sessionId: sid }).data[0] : undefined;
    if (!s) return block('Give target = the sessionId this applies to.');
    if (s.status !== 'OPEN') return block(`Session ${sid} is ${s.status}.`);
    const r = latestRead(api, ctx.laneId);
    const clear = !!r?.plate && r.readQuality === 'NORMAL' && r.confidence >= 0.85;
    // No other OPEN session may share (or nearly share) the exit plate.
    const others = r?.plate ? api.findSessions({ plateFuzzy: r.plate, status: 'OPEN' }).data.filter((x) => x.sessionId !== sid) : [];
    const fits =
      action === 'RESTORE_SESSION' ? s.plate === r?.plate // lost ticket: the session's own plate is read at the exit
        : action === 'CORRECT_SESSION_PLATE' ? !!s.plate && !!r?.plate && s.plate !== r.plate && platesSimilar(s.plate, r.plate) // OCR look-alike only
          : !s.plate; // LINK_LPR_READ: the session has no plate yet
    const certain = clear && others.length === 0 && fits;
    if (!certain && approval !== 'MANAGER' && approval !== 'FINANCE') return decide('MANAGER');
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
