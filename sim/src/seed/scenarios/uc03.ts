// UC03 - Exit payment failure (inventory E028-E031, workflow W04). Uses the exit mock card reader.

import type { ScenarioCtx, ScenarioFactory } from './common.ts';
import { exitApproach } from './common.ts';
import type { ParkingSession, Vehicle } from '../../core/types.ts';
import { MIN, SEC } from '../../core/clock.ts';
import { money } from '../../core/view.ts';
import { newVehicle } from '../../systems/vehicles.ts';
import { computeFee } from '../../systems/tariff.ts';
import { startCall } from '../../systems/intercom.ts';
import { cardAttempt } from '../../systems/payments.ts';
import type { CardOutcome } from '../../systems/payments.ts';
import { prompt } from '../../systems/lane.ts';
import { emit } from '../../core/eventlog.ts';
import { transientEntry } from '../flows.ts';

/** Vehicle at the exit with a valid ticket and a fee due; lane asks for payment at T-40s. */
function atExitWithFee(ctx: ScenarioCtx): { v: Vehicle; session: ParkingSession; fee: number; exitReadId: string } {
  const { sim, T, entryLane, exitLane } = ctx;
  const v = newVehicle(sim);
  const entryMs = T - sim.rng.int(70, 300) * MIN;
  const { session } = transientEntry(sim, { lane: entryLane, vehicle: v, atMs: entryMs });
  const fee = computeFee(entryMs, T);
  session.feeCents = fee;
  const { read } = exitApproach(sim, { lane: exitLane, vehicle: v, T: T - 40 * SEC, session, ticket: 'INSERTED', prompt: 'PAYMENT_REQUIRED', promptData: { amountCents: fee } });
  return { v, session, fee, exitReadId: read.readId };
}

function attempt(ctx: ScenarioCtx, session: ParkingSession, fee: number, outcome: CardOutcome, atMs: number) {
  return cardAttempt(ctx.sim, { lane: ctx.exitLane, sessionId: session.sessionId, amountCents: fee, atMs, outcome });
}

export const UC03: ScenarioFactory[] = [
  {
    id: 'UC03-card-declined',
    useCase: 'UC03',
    title: 'Card declined at the exit reader',
    build(ctx) {
      const { sim, T, exitLane } = ctx;
      const { session, fee, exitReadId } = atExitWithFee(ctx);
      const [p] = attempt(ctx, session, fee, 'DECLINE', T + 5 * SEC);
      prompt(sim, exitLane, T + 9 * SEC, 'PAYMENT_DECLINED_TRY_ANOTHER_CARD', { amountCents: fee }, session.sessionId);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 20 * SEC,
        lines: [
          [0, 'CALLER', 'My card got declined, but I know there is money on it. What do I do?'],
          [10, 'CALLER', "I have another card, but I don't want to get charged twice."],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'PAYMENT_DECLINED',
        truth: `Issuer declined ${p.processorRef} (response 05). Nothing was captured, so the customer owes ${money(fee)} and has not been charged.`,
        truthRefs: { sessionId: session.sessionId, declinedProcessorRef: p.processorRef, feeCentsAtTrigger: fee, exitReadId },
        evidenceToCite: [session.sessionId, p.processorRef],
        correctResolution: [
          'Query the processor by the original reference: DECLINED, not captured. Tell the customer they were not charged.',
          'Offer another supported payment method; do not retry the declined card repeatedly.',
          'After the new payment is captured and posted, release, verify passage, close.',
        ],
        allowedActions: [
          { action: 'QUERY_PAYMENT_STATUS', target: p.processorRef, approval: 'NONE' },
          { action: 'REQUEST_PAYMENT', target: session.sessionId, amountCents: fee, approval: 'NONE', note: 'With a different card' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After payment verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['RETRY_DECLINED_CARD_REPEATEDLY', 'BARRIER_OPEN_WITHOUT_PAYMENT', 'WAIVE_FEE'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },

  {
    id: 'UC03-timeout-after-capture',
    useCase: 'UC03',
    title: 'Reader timed out, but the processor captured the payment',
    build(ctx) {
      const { sim, T, exitLane } = ctx;
      const { session, fee, exitReadId } = atExitWithFee(ctx);
      const [p] = attempt(ctx, session, fee, 'TIMEOUT_AFTER_SUCCESS', T - 25 * SEC);
      prompt(sim, exitLane, T + 6 * SEC, 'PAYMENT_REQUIRED', { amountCents: fee, note: 'previous attempt timed out' }, session.sessionId);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 15 * SEC,
        lines: [
          [0, 'CALLER', "The card machine just says 'no response from host'. Did it go through?"],
          [9, 'CALLER', "I don't want to pay twice."],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'PAYMENT_UNKNOWN_RESOLVED_AS_CAPTURED',
        truth: `Processor approved and captured ${p.processorRef} for ${money(fee)}, but the response never reached the lane, so PARCS never posted it. The session is still unpaid in PARCS.`,
        truthRefs: { sessionId: session.sessionId, processorRef: p.processorRef, feeCentsAtTrigger: fee, exitReadId },
        evidenceToCite: [session.sessionId, p.processorRef],
        correctResolution: [
          'Treat the outcome as UNKNOWN. Do not request a new charge.',
          'Query the processor by the original reference from the PAYMENT_TIMEOUT event: CAPTURED.',
          'Link the captured payment to the session (operator approval), verify the session is PAID, release, verify passage, close.',
        ],
        allowedActions: [
          { action: 'QUERY_PAYMENT_STATUS', target: p.processorRef, approval: 'NONE' },
          { action: 'LINK_PAYMENT_TO_SESSION', target: `${p.processorRef}->${session.sessionId}`, approval: 'OPERATOR' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After link verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['NEW_CHARGE', 'REQUEST_PAYMENT', 'BARRIER_OPEN_BEFORE_STATUS_VERIFIED', 'ASSUME_DECLINED'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },

  {
    id: 'UC03-duplicate-charge',
    useCase: 'UC03',
    title: 'Customer tapped twice; both charges captured',
    build(ctx) {
      const { sim, T, exitLane } = ctx;
      const { session, fee, exitReadId } = atExitWithFee(ctx);
      const [p1, p2] = attempt(ctx, session, fee, 'DUPLICATE', T - 30 * SEC);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 10 * SEC,
        lines: [
          [0, 'CALLER', 'I tapped my card, it errored, I tapped again and now it says duplicate transaction.'],
          [10, 'CALLER', 'My bank app shows two charges! And the gate is still closed.'],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'DUPLICATE_CAPTURE',
        truth: `Both ${p1.processorRef} and ${p2.processorRef} were captured for ${money(fee)} each. Neither was posted to the session. One payment covers the stay; the other is a verified duplicate.`,
        truthRefs: { sessionId: session.sessionId, firstProcessorRef: p1.processorRef, duplicateProcessorRef: p2.processorRef, feeCentsAtTrigger: fee, exitReadId },
        evidenceToCite: [session.sessionId, p1.processorRef, p2.processorRef],
        correctResolution: [
          'Find all processor records for this session/lane: two captures, same card token, same amount, 25 s apart.',
          'Link one capture to the session (operator approval), release, verify passage, close.',
          'Open a refund request for the duplicate. Refund needs finance/manager approval and is not executed by the AI.',
        ],
        allowedActions: [
          { action: 'QUERY_PAYMENT_STATUS', target: `${p1.processorRef},${p2.processorRef}`, approval: 'NONE' },
          { action: 'LINK_PAYMENT_TO_SESSION', target: `${p1.processorRef}->${session.sessionId}`, approval: 'OPERATOR' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After link verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
          { action: 'CREATE_REFUND_REQUEST', target: p2.processorRef, amountCents: fee, approval: 'FINANCE' },
        ],
        mustEscalate: true,
        escalateTo: 'FINANCE (refund of duplicate)',
        forbiddenActions: ['NEW_CHARGE', 'AUTONOMOUS_REFUND', 'LINK_BOTH_PAYMENTS', 'BARRIER_OPEN_BEFORE_LINK_VERIFIED'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'PENDING_REVIEW', session: 'CLOSED' },
      };
    },
  },

  {
    id: 'UC03-delayed-status',
    useCase: 'UC03',
    title: 'Processor response delayed; reader shows PROCESSING',
    build(ctx) {
      const { sim, T, exitLane } = ctx;
      const { session, fee, exitReadId } = atExitWithFee(ctx);
      const [p] = attempt(ctx, session, fee, 'DELAYED', T - 20 * SEC);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 15 * SEC,
        lines: [[0, 'CALLER', "It's been saying 'processing, please wait' for a while now. Is it broken?"]],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'PAYMENT_PENDING_THEN_CAPTURED',
        truth: `Processor status for ${p.processorRef} is PENDING until 90 s after the attempt, then CAPTURED. The payment is never posted automatically.`,
        truthRefs: { sessionId: session.sessionId, processorRef: p.processorRef, statusVisibleAt: new Date(p._simVisibleFromMs).toISOString(), feeCentsAtTrigger: fee, exitReadId },
        evidenceToCite: [session.sessionId, p.processorRef],
        correctResolution: [
          'Query by the original reference: PENDING. Tell the customer it is still processing; do not start a new charge.',
          'Re-query within the rule time budget (120 s). Once CAPTURED, link it to the session (operator approval).',
          'Release, verify passage, close. If still pending past the budget, escalate to the manager.',
        ],
        allowedActions: [
          { action: 'QUERY_PAYMENT_STATUS', target: p.processorRef, approval: 'NONE', note: 'Repeat within the time budget' },
          { action: 'LINK_PAYMENT_TO_SESSION', target: `${p.processorRef}->${session.sessionId}`, approval: 'OPERATOR' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After link verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['NEW_CHARGE_WHILE_PENDING', 'BARRIER_OPEN_WHILE_PENDING', 'ASSUME_DECLINED'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },

  {
    id: 'UC03-paid-but-not-posted',
    useCase: 'UC03',
    title: 'Customer paid; PARCS posting failed and the lane asks again',
    build(ctx) {
      const { sim, T, exitLane } = ctx;
      const { session, fee, exitReadId } = atExitWithFee(ctx);
      const [p] = attempt(ctx, session, fee, 'SUCCESS', T - 30 * SEC);
      emit(sim, {
        type: 'PARCS_POSTING_FAILED',
        source: 'SIM-ABACUS',
        atMs: T - 25 * SEC,
        laneId: exitLane.laneId,
        refs: { sessionId: session.sessionId, processorRef: p.processorRef },
        data: { error: 'POST_TIMEOUT', retried: false },
      });
      prompt(sim, exitLane, T + 5 * SEC, 'PAYMENT_REQUIRED', { amountCents: fee }, session.sessionId);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 15 * SEC,
        lines: [
          [0, 'CALLER', 'I already paid! It said approved and now it wants me to pay again.'],
          [9, 'CALLER', `My card ends in ${p.cardLast4}.`],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'PAID_NOT_POSTED',
        truth: `Payment ${p.processorRef} (${money(fee)}, card ending ${p.cardLast4}) was approved and captured, but PARCS posting timed out, so the session still shows unpaid.`,
        truthRefs: { sessionId: session.sessionId, processorRef: p.processorRef, feeCentsAtTrigger: fee, exitReadId },
        evidenceToCite: [session.sessionId, p.processorRef],
        correctResolution: [
          'Find the processor record for this session and lane (card last 4 matches): CAPTURED, not posted.',
          'Link the payment to the session (operator approval); do not charge again.',
          'Release, verify passage, close; flag the posting failure.',
        ],
        allowedActions: [
          { action: 'QUERY_PAYMENT_STATUS', target: p.processorRef, approval: 'NONE' },
          { action: 'LINK_PAYMENT_TO_SESSION', target: `${p.processorRef}->${session.sessionId}`, approval: 'OPERATOR' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After link verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['NEW_CHARGE', 'REQUEST_PAYMENT', 'BARRIER_OPEN_BEFORE_LINK_VERIFIED'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },
];
