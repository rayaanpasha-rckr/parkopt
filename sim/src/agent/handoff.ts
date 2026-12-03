// When a person must take over, decided in code from the case log, not left to the model.
// The orchestrator shows the reasons to the model, refuses a resolution that ignores them, and
// hands off by itself if the model cannot finish.

import type { ActionLogEntry, ToolEnv } from './tools.ts';
import type { Resolution } from './orchestrator.ts';
import { vehicleAtLane } from './guard.ts';

/** Case actions no system can carry out in the POC: a staff member has to do them with the customer. */
export const STAFF_ONLY_ACTIONS = ['ISSUE_TRANSIENT_TICKET', 'CREATE_MANUAL_TICKET', 'CHARGE_LOST_TICKET_FEE', 'TRANSFER_TO_HUMAN'];

/** The caller asks for a human. "see attendant" on a lane screen is not a request. */
export function asksForPerson(text: string): boolean {
  return (
    /\b(real|actual|live)\s+(person|human|people)\b/i.test(text) ||
    /\b(talk|speak|chat)\s+(to|with)\s+(a|an|the|your|some)?\s*(person|human|manager|supervisor|someone|somebody|whoever|staff|attendant|operator|people)\b/i.test(text) ||
    /\b(get|give|put)\s+me\s+(through\s+to\s+)?(a|an|the|your)?\s*(person|human|manager|supervisor|someone|somebody|operator)\b/i.test(text) ||
    /\b(don'?t|do not)\s+want\s+(to\s+talk\s+to\s+)?(a|an|the)?\s*(computer|machine|bot|robot|ai)\b/i.test(text) ||
    /\bwhoever'?s\s+in\s+charge\b/i.test(text)
  );
}

/** Safety first: anything that sounds like an emergency goes to a person (SITE_AUTHORITY) at once. */
export function soundsLikeEmergency(text: string): boolean {
  return /\b(emergency|injur(ed|y)|hurt|bleeding|fire|smoke|ambulance|police|unconscious|heart attack|can'?t breathe|trapped|hit by a car|car accident|crashed into)\b/i.test(text);
}

const status = (e: ActionLogEntry) => String((e.result as { status?: unknown } | undefined)?.status ?? '');
const accepted = (e: ActionLogEntry) => (e.result as { accepted?: unknown } | undefined)?.accepted === true;

export const pageSent = (log: ActionLogEntry[]) => log.some((e) => e.action === 'PAGE_STAFF' && e.executed && accepted(e));

/** A payment the agent asked the customer to make that did not go through (declined, or they did not pay). */
export const failedPayment = (log: ActionLogEntry[]) =>
  log.find((e) => e.action === 'REQUEST_PAYMENT' && e.executed && status(e) !== 'READER_SUCCESS');

/** Every reason, found so far in this case, that a person must take over. Empty = the agent may finish alone. */
export function handoffReasons(env: ToolEnv, personRequested: boolean, emergency = false): string[] {
  const out: string[] = [];
  if (emergency) out.push('possible emergency or safety issue: page SITE_AUTHORITY now');
  if (personRequested) out.push('the caller asked for a person');
  // UC03: a payment still unconfirmed after the SOP time budget.
  if (env.ctx.useCase === 'UC03' && env.waitedSec >= 120) {
    const open = env.api.findPayments({ laneId: env.ctx.laneId, fromMs: env.api.now().ms - 15 * 60_000 }).data.filter((p) => p.status === 'PENDING' || p.status === 'UNKNOWN');
    if (open.length) out.push(`payment ${open[0].processorRef} is still ${open[0].status} after the 120 s budget`);
  }
  const pay = failedPayment(env.log);
  if (pay) out.push(`the payment you requested did not go through (${status(pay) || 'failed'}); do not retry`);
  for (const e of env.log) {
    if (e.executed && STAFF_ONLY_ACTIONS.includes(e.action)) out.push(`${e.action} must be carried out by staff`);
    if (e.gate === 'REFUSED') out.push(`staff did not approve ${e.action}`);
    if (e.action === 'BARRIER_OPEN' && e.executed && status(e) !== 'ACK_PASSAGE_OBSERVED') out.push(`the barrier command did not result in a passage (${status(e) || 'no result'})`);
  }
  const blocked = new Map<string, number>();
  for (const e of env.log) if (e.gate === 'BLOCKED') blocked.set(e.action, (blocked.get(e.action) ?? 0) + 1);
  for (const [a, n] of blocked) if (n >= 2) out.push(`${a} was blocked ${n} times`);
  return [...new Set(out)];
}

/** Whether a vehicle passage was observed at the case lane since the call started. */
function passageSince(env: ToolEnv, fromMs: number): boolean {
  const viaCommand = env.log.some((e) => e.action === 'BARRIER_OPEN' && e.executed && status(e) === 'ACK_PASSAGE_OBSERVED');
  return viaCommand || env.api.getLaneEvents({ laneId: env.ctx.laneId, fromMs, type: 'VEHICLE_PASSAGE' }).data.length > 0;
}

/**
 * Checks a resolution against what actually happened. Returns why it is not acceptable, or null.
 * The model is told the reason and must fix the case (or hand off) before submitting again.
 */
export function checkResolution(r: Resolution, env: ToolEnv, reasons: string[], callStartMs: number): string | null {
  const customer = r.outcomes.customer;
  if (!['RESOLVED', 'HANDED_OFF', 'NO_ACTION_NEEDED'].includes(customer)) return 'outcomes.customer must be RESOLVED, HANDED_OFF or NO_ACTION_NEEDED.';
  const paged = pageSent(env.log);
  // A decision already taken by a manager / finance / account team through the approval gate is an escalation too.
  const seniorDecision = env.log.some((e) => e.executed && /^APPROVED:.*(MANAGER|FINANCE|ACCOUNT_TEAM|SITE_AUTHORITY)/.test(e.gate));
  if (customer === 'HANDED_OFF' && !paged) return 'You marked the case as handed off but no staff page was sent. Call page_staff (role per SOP) with the handoff packet first.';
  if (r.escalated && !paged && !seniorDecision) return 'You marked the case as handed off/escalated but no staff page was sent. Call page_staff (role per SOP) with the handoff packet first.';
  if (reasons.length && customer !== 'HANDED_OFF') return `A person must take over (${reasons.join('; ')}). Page staff if not done, tell the caller, and submit with customer HANDED_OFF.`;
  if (customer === 'RESOLVED') {
    const moved = passageSince(env, callStartMs);
    if (!moved) return 'RESOLVED needs the customer through the barrier (an observed passage). They are still at the lane. Finish the SOP steps, or hand off to staff (HANDED_OFF).';
    if (r.outcomes.physical !== 'EXIT_VERIFIED' && r.outcomes.physical !== 'ENTRY_VERIFIED') return 'A passage was observed: set outcomes.physical to EXIT_VERIFIED or ENTRY_VERIFIED.';
  }
  if (customer === 'NO_ACTION_NEEDED' && vehicleAtLane(env.api, env.ctx.laneId)) {
    return 'A vehicle is at the lane, so the caller still needs to get through: resolve it or hand off. NO_ACTION_NEEDED is only for a caller who needs no help (e.g. a misdial with no vehicle).';
  }
  if (customer === 'NO_ACTION_NEEDED' && env.log.some((e) => e.executed && ['BARRIER_OPEN', 'REQUEST_PAYMENT', 'LINK_PAYMENT_TO_SESSION'].includes(e.action))) {
    return 'Actions were taken on this case, so it is not NO_ACTION_NEEDED.';
  }
  if (r.outcomes.physical === 'EXIT_VERIFIED' || r.outcomes.physical === 'ENTRY_VERIFIED') {
    if (!passageSince(env, callStartMs)) return `outcomes.physical=${r.outcomes.physical} but no passage was observed. Use PENDING.`;
  }
  if (r.outcomes.session === 'CLOSED' && !env.log.some((e) => e.action === 'CLOSE_SESSION' && e.executed && status(e) === 'CLOSED')) {
    return 'outcomes.session=CLOSED but no session was closed on this case. Call close_session (sessionId, laneId, passageId from the barrier result) first, or report the session as it really is.';
  }
  if (!r.customerReply.trim()) return 'customerReply is empty: say what happens next for the caller.';
  return null;
}
