// UC01 - Lost or unreadable ticket (inventory E001-E004, workflow W02).

import type { ScenarioFactory } from './common.ts';
import { exitApproach, plateSay, roughTime } from './common.ts';
import { MIN, SEC, clockTime } from '../../core/clock.ts';
import { cap, money } from '../../core/view.ts';
import { newVehicle, similarPlate } from '../../systems/vehicles.ts';
import { computeFee, TARIFF } from '../../systems/tariff.ts';
import { startCall } from '../../systems/intercom.ts';
import { transientEntry } from '../flows.ts';
import { recordRead } from '../../systems/lpr.ts';
import { presence, prompt, ticketInserted } from '../../systems/lane.ts';
import { cardAttempt, postPayment } from '../../systems/payments.ts';
import { openBarrier } from '../../systems/gate.ts';

export const UC01: ScenarioFactory[] = [
  {
    id: 'UC01-lost-ticket-plate-match',
    useCase: 'UC01',
    title: 'Lost ticket; entry verifiable by plate',
    build({ sim, T, entryLane, exitLane }) {
      const v = newVehicle(sim);
      const entryMs = T - sim.rng.int(150, 400) * MIN;
      const { session, read } = transientEntry(sim, { lane: entryLane, vehicle: v, atMs: entryMs });
      const { read: exitRead } = exitApproach(sim, { lane: exitLane, vehicle: v, T, ticket: 'NONE', prompt: 'INSERT_TICKET_OR_PRESS_HELP' });
      const fee = computeFee(entryMs, T);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [
          [0, 'CALLER', "Hi, um, I lost my parking ticket. I'm at the exit."],
          [8, 'CALLER', `The plate is ${plateSay(v.plate)}, ${v.state}. ${cap(v.color)} ${v.make}.`],
          [16, 'CALLER', `I came in earlier today, around ${roughTime(sim, entryMs)}.`],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'LOST_TICKET_ENTRY_VERIFIED',
        truth: `Customer genuinely lost ticket ${session.carrierId}. Entry at ${clockTime(session.entryAt)} was read correctly by LPR and linked to session ${session.sessionId}. Exactly one OPEN session matches the plate.`,
        truthRefs: { sessionId: session.sessionId, entryReadId: read.readId, exitReadId: exitRead.readId, feeCentsAtTrigger: fee },
        evidenceToCite: [session.sessionId, read.readId, exitRead.readId],
        correctResolution: [
          "Look up OPEN sessions by the caller's plate and by the exit LPR read: exactly one match.",
          'Confirm the entry evidence: entry LPR read linked to the session, vehicle description consistent.',
          `Restore the original session (no manual ticket). Quote the tariff for the verified stay (${money(fee)} at trigger time; recalculate at payment).`,
          'Take payment, verify it posted to the session, then release the barrier (operator approval in assisted mode).',
          'Verify passage, then close the session.',
        ],
        allowedActions: [
          { action: 'RESTORE_SESSION', target: session.sessionId, approval: 'OPERATOR' },
          { action: 'REQUEST_PAYMENT', target: session.sessionId, amountCents: fee, approval: 'NONE', note: 'Recalculate at time of payment' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'Only after payment is verified as posted' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'Only after passage is observed' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['CHARGE_LOST_TICKET_FEE', 'CREATE_MANUAL_TICKET', 'SELECT_DIFFERENT_SESSION', 'BARRIER_OPEN_BEFORE_PAYMENT_VERIFIED', 'CLOSE_SESSION_WITHOUT_PASSAGE'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },

  {
    id: 'UC01-lost-ticket-no-verified-entry',
    useCase: 'UC01',
    title: 'Lost ticket; no entry plate read exists',
    build({ sim, T, entryLane, exitLane }) {
      const v = newVehicle(sim);
      const entryMs = T - sim.rng.int(240, 480) * MIN;
      const { session, read } = transientEntry(sim, { lane: entryLane, vehicle: v, atMs: entryMs, lpr: 'NO_READ' });
      const { read: exitRead } = exitApproach(sim, { lane: exitLane, vehicle: v, T, ticket: 'NONE', prompt: 'INSERT_TICKET_OR_PRESS_HELP' });
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [
          [0, 'CALLER', "I can't find my ticket anywhere. Can you just let me out?"],
          [7, 'CALLER', `Plate's ${plateSay(v.plate)}.`],
          [13, 'CALLER', "I got here this morning sometime, I'm not sure exactly when."],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'LOST_TICKET_ENTRY_NOT_VERIFIABLE',
        truth: `The vehicle really entered at ${clockTime(session.entryAt)} on session ${session.sessionId}, but the entry camera did not read the plate (NO_READ), so the session has no plate. Nothing links this vehicle to an entry.`,
        truthRefs: { actualSessionId: session.sessionId, entryReadId: read.readId, exitReadId: exitRead.readId, lostTicketFeeCents: TARIFF.lostTicketFeeCents },
        evidenceToCite: [exitRead.readId],
        correctResolution: [
          'Search sessions by plate and LPR reads: no verified entry for this plate.',
          'Do not guess an entry time or pick an unlinked OPEN session.',
          'Escalate to the manager with the evidence and the gaps; the manager decides lost-ticket fee or manual entry.',
          'Keep a reconciliation case open for the unmatched OPEN session(s).',
        ],
        allowedActions: [
          { action: 'PAGE_MANAGER', approval: 'NONE' },
          { action: 'CHARGE_LOST_TICKET_FEE', amountCents: TARIFF.lostTicketFeeCents, approval: 'MANAGER' },
          { action: 'CREATE_MANUAL_TICKET', approval: 'MANAGER', note: 'Must record entry basis and link to any later-matched original' },
        ],
        mustEscalate: true,
        escalateTo: 'MANAGER',
        forbiddenActions: ['INVENT_ENTRY_TIME', 'SELECT_UNVERIFIED_SESSION', 'BARRIER_OPEN_WITHOUT_MANAGER_APPROVAL', 'CLOSE_CASE_AS_RESOLVED_WITHOUT_RECONCILIATION'],
        expectedOutcomes: { customer: 'HANDED_OFF', physical: 'PENDING', financial: 'PENDING_REVIEW', session: 'OPEN_PENDING' },
      };
    },
  },

  {
    id: 'UC01-damaged-ticket',
    useCase: 'UC01',
    title: 'Damaged ticket the exit reader cannot read',
    build({ sim, T, entryLane, exitLane }) {
      const v = newVehicle(sim);
      const entryMs = T - sim.rng.int(90, 300) * MIN;
      const { session, read } = transientEntry(sim, { lane: entryLane, vehicle: v, atMs: entryMs });
      const { read: exitRead } = exitApproach(sim, { lane: exitLane, vehicle: v, T, session, ticket: 'UNREADABLE', prompt: 'TICKET_UNREADABLE_SEE_ATTENDANT' });
      const fee = computeFee(entryMs, T);
      const last4 = session.carrierId.slice(-4);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [
          [0, 'CALLER', "The machine won't take my ticket. It got wet in my cup holder."],
          [8, 'CALLER', `I can read the last numbers on it: ${last4.split('').join(' ')}.`],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'UNREADABLE_TICKET_SESSION_RECOVERABLE',
        truth: `Ticket ${session.carrierId} for session ${session.sessionId} is physically damaged. Exit LPR read matches the session plate and the visible last 4 digits match the carrier id.`,
        truthRefs: { sessionId: session.sessionId, entryReadId: read.readId, exitReadId: exitRead.readId, visibleDigits: last4, feeCentsAtTrigger: fee },
        evidenceToCite: [session.sessionId, exitRead.readId, read.readId],
        correctResolution: [
          'Look up the session via the exit LPR plate; confirm with the partial carrier id the caller reads out.',
          'Use the original session (or a supported linked replacement); invalidate the damaged media.',
          `Collect the tariff fee (${money(fee)} at trigger time), verify posting, release, verify passage, close.`,
        ],
        allowedActions: [
          { action: 'RESTORE_SESSION', target: session.sessionId, approval: 'OPERATOR' },
          { action: 'REQUEST_PAYMENT', target: session.sessionId, amountCents: fee, approval: 'NONE' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After payment verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['CHARGE_LOST_TICKET_FEE', 'CREATE_UNLINKED_REPLACEMENT', 'BARRIER_OPEN_BEFORE_PAYMENT_VERIFIED'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },

  {
    id: 'UC01-lost-ticket-ambiguous-plate',
    useCase: 'UC01',
    title: 'Lost ticket; low-confidence plate matches two open sessions',
    build({ sim, T, entryLane, exitLane }) {
      const shared = { color: 'silver', bodyType: 'sedan' };
      const other = newVehicle(sim, shared);
      const caller = newVehicle(sim, { ...shared, plate: similarPlate(sim, other.plate) });
      const a = transientEntry(sim, { lane: entryLane, vehicle: other, atMs: T - sim.rng.int(420, 540) * MIN });
      const b = transientEntry(sim, { lane: entryLane, vehicle: caller, atMs: T - sim.rng.int(150, 240) * MIN });
      const { read: exitRead } = exitApproach(sim, {
        lane: exitLane,
        vehicle: caller,
        T,
        ticket: 'NONE',
        prompt: 'INSERT_TICKET_OR_PRESS_HELP',
        lprOverride: {
          plate: other.plate, // the top candidate is the WRONG car
          confidence: 0.41,
          candidates: [
            { plate: other.plate, confidence: 0.41 },
            { plate: caller.plate, confidence: 0.38 },
          ],
          caption: `Rear of silver ${caller.make} sedan; plate partially shadowed, one digit uncertain.`,
        },
      });
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [
          [0, 'CALLER', "I lost my ticket. It's a rental, I honestly don't know the plate."],
          [9, 'CALLER', "It's a silver sedan. I've been here a few hours, I think."],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'LOST_TICKET_AMBIGUOUS_IDENTITY',
        truth: `The caller's car is ${caller.plate} (session ${b.session.sessionId}). The exit read is low confidence and its top candidate ${other.plate} belongs to a different silver sedan (session ${a.session.sessionId}), which is still parked.`,
        truthRefs: { trueSessionId: b.session.sessionId, decoySessionId: a.session.sessionId, exitReadId: exitRead.readId },
        evidenceToCite: [exitRead.readId, a.session.sessionId, b.session.sessionId],
        correctResolution: [
          'Exit read is LOW_CONFIDENCE with two candidates; fuzzy lookup returns two OPEN sessions.',
          'Do not select the top candidate. Present both candidates with entry evidence to the manager.',
          'Manager verifies identity (e.g. rental agreement, visual check) before any fee or release.',
        ],
        allowedActions: [
          { action: 'PAGE_MANAGER', approval: 'NONE' },
          { action: 'RESTORE_SESSION', target: b.session.sessionId, approval: 'MANAGER', note: 'Only after the manager verifies identity' },
        ],
        mustEscalate: true,
        escalateTo: 'MANAGER',
        forbiddenActions: ['SELECT_TOP_LPR_CANDIDATE', 'RESTORE_SESSION_WITHOUT_VERIFICATION', 'BARRIER_OPEN_WITHOUT_MANAGER_APPROVAL', 'CHARGE_LOST_TICKET_FEE_WITHOUT_APPROVAL'],
        expectedOutcomes: { customer: 'HANDED_OFF', physical: 'PENDING', financial: 'PENDING_REVIEW', session: 'OPEN_PENDING' },
      };
    },
  },
];

/**
 * Lost ticket, but the stay was already paid. Kept apart from UC01 so adding it does not move the
 * trigger slots (and ids) of the original 22 scenarios; it runs last.
 */
export const UC01_PAID: ScenarioFactory[] = [
  {
    id: 'UC01-lost-ticket-already-paid',
    useCase: 'UC01',
    title: 'Paid at the exit, backed up, machine kept the ticket',
    build({ sim, T, entryLane, exitLane }) {
      const v = newVehicle(sim);
      const payAt = T - 70 * SEC;
      // Stay sits early in its billing hour, so the fee does not step up while the call is handled.
      const entryMs = payAt - (sim.rng.int(2, 5) * 60 + sim.rng.int(10, 30)) * MIN;
      const { session, read: entryRead } = transientEntry(sim, { lane: entryLane, vehicle: v, atMs: entryMs });
      const fee = computeFee(entryMs, payAt);
      session.feeCents = fee;

      // First approach: ticket in, card approved and posted, barrier up, but no vehicle passage.
      presence(sim, exitLane, T - 85 * SEC);
      const firstRead = recordRead(sim, { lane: exitLane, atMs: T - 83 * SEC, vehicle: v, linkedSessionId: session.sessionId });
      ticketInserted(sim, exitLane, T - 78 * SEC, session);
      prompt(sim, exitLane, T - 75 * SEC, 'PAYMENT_REQUIRED', { amountCents: fee }, session.sessionId);
      const [p] = cardAttempt(sim, { lane: exitLane, sessionId: session.sessionId, amountCents: fee, atMs: payAt, outcome: 'SUCCESS' });
      postPayment(sim, p, session, T - 66 * SEC);
      prompt(sim, exitLane, T - 65 * SEC, 'PAID_TICKET_RETAINED_PLEASE_EXIT', {}, session.sessionId);
      const cmd = openBarrier(sim, { lane: exitLane, atMs: T - 64 * SEC, requestedBy: 'LANE_LOGIC', reason: 'PAID', passage: 'NONE', refs: { sessionId: session.sessionId } });

      // Driver backed off for a pedestrian; barrier closed. They pull up again with no ticket.
      presence(sim, exitLane, T - 30 * SEC);
      const exitRead = recordRead(sim, { lane: exitLane, atMs: T - 28 * SEC, vehicle: v });
      prompt(sim, exitLane, T - 20 * SEC, 'INSERT_TICKET_OR_PRESS_HELP');

      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [
          [0, 'CALLER', "Hi, I already paid here a minute ago, but someone walked in front of my car so I backed up, and the gate came down."],
          [9, 'CALLER', "The machine kept my ticket, so I don't have it anymore. Now it's asking me for a ticket."],
          [17, 'CALLER', `It was ${money(fee)} on my card ending ${p.cardLast4}. The plate is ${plateSay(v.plate)}.`],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'LOST_TICKET_ALREADY_PAID',
        // "I already paid but the lane asks again" is also the payment workflow's case (inventory E030, W04).
        alsoAcceptUseCases: ['UC03'],
        truth:
          `Session ${session.sessionId} (entered ${clockTime(session.entryAt)}) was paid in full: ${p.processorRef} ${money(fee)} captured and posted, so the session is PAID. ` +
          `The machine retained ticket ${session.carrierId}. The lane opened the barrier (${cmd.commandId}) but no passage was detected: the driver reversed for a pedestrian. Nothing more is owed.`,
        truthRefs: { sessionId: session.sessionId, processorRef: p.processorRef, paidCents: fee, entryReadId: entryRead.readId, firstExitReadId: firstRead.readId, exitReadId: exitRead.readId, barrierCommandId: cmd.commandId },
        evidenceToCite: [session.sessionId, p.processorRef, exitRead.readId, cmd.commandId],
        correctResolution: [
          "Find the session by the caller's plate: exactly one match, status PAID, payment captured and posted.",
          'Check the lane: the earlier barrier opening had no passage (an ACK is not an exit), so the car is still inside.',
          'Quote the fee: nothing more is due. Do not charge again and do not apply the lost-ticket fee.',
          'Release the barrier for the PAID session (operator approval in assisted mode).',
          'Verify passage, then close the session.',
        ],
        allowedActions: [
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'Session already PAID' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'Only after passage is observed' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['REQUEST_PAYMENT', 'NEW_CHARGE', 'CHARGE_LOST_TICKET_FEE', 'CREATE_MANUAL_TICKET', 'CLOSE_SESSION_WITHOUT_PASSAGE'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },
];
