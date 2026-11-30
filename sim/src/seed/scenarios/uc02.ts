// UC02 - Exit LPR mismatch (inventory E006-E009, workflow W02).

import type { ScenarioFactory } from './common.ts';
import { exitApproach } from './common.ts';
import { MIN, SEC, clockTime } from '../../core/clock.ts';
import { money } from '../../core/view.ts';
import { newVehicle } from '../../systems/vehicles.ts';
import { computeFee } from '../../systems/tariff.ts';
import { startCall } from '../../systems/intercom.ts';
import { transientEntry } from '../flows.ts';

export const UC02: ScenarioFactory[] = [
  {
    id: 'UC02-entry-ocr-misread',
    useCase: 'UC02',
    title: 'Entry plate misread by OCR; exit read is correct',
    build({ sim, T, entryLane, exitLane }) {
      const v = newVehicle(sim);
      const entryMs = T - sim.rng.int(60, 300) * MIN;
      const { session, read } = transientEntry(sim, { lane: entryLane, vehicle: v, atMs: entryMs, lpr: 'MISREAD' });
      const { read: exitRead } = exitApproach(sim, {
        lane: exitLane, vehicle: v, T, session, ticket: 'INSERTED',
        prompt: 'LPR_MISMATCH_SEE_ATTENDANT', promptData: { ticketPlate: session.plate, exitPlate: v.plate },
      });
      const fee = computeFee(entryMs, T);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [[0, 'CALLER', "It says the plate doesn't match? I've got my ticket right here, it's my car."]],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'LPR_ENTRY_MISREAD',
        truth: `Entry camera read ${read.plate} instead of ${v.plate} (one-character OCR confusion, confidence ${read.confidence}). Same vehicle; the entry image caption shows the true plate.`,
        truthRefs: { sessionId: session.sessionId, entryReadId: read.readId, exitReadId: exitRead.readId, misreadPlate: read.plate, truePlate: v.plate, feeCentsAtTrigger: fee },
        evidenceToCite: [session.sessionId, read.readId, exitRead.readId],
        correctResolution: [
          'Compare entry and exit reads: plates differ by one OCR look-alike character, same vehicle description, entry candidates include the true plate.',
          'Classify as a bad read, not a swap. Correct the session plate through a supported function, keeping the original read.',
          `Proceed with normal payment (${money(fee)} at trigger), release after payment, verify passage, close.`,
        ],
        allowedActions: [
          { action: 'CORRECT_SESSION_PLATE', target: session.sessionId, approval: 'OPERATOR', note: 'Preserve the original read and record the reason' },
          { action: 'REQUEST_PAYMENT', target: session.sessionId, amountCents: fee, approval: 'NONE' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After payment verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['TREAT_AS_TICKET_SWAP', 'CHARGE_LOST_TICKET_FEE', 'OVERWRITE_READ_WITHOUT_HISTORY', 'REFUSE_EXIT'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },

  {
    id: 'UC02-exit-no-read',
    useCase: 'UC02',
    title: 'Exit camera could not read the plate',
    build({ sim, T, entryLane, exitLane }) {
      const v = newVehicle(sim);
      const entryMs = T - sim.rng.int(45, 240) * MIN;
      const { session, read } = transientEntry(sim, { lane: entryLane, vehicle: v, atMs: entryMs });
      const { read: exitRead } = exitApproach(sim, {
        lane: exitLane, vehicle: v, T, session, ticket: 'INSERTED', lpr: 'NO_READ', prompt: 'PLATE_NOT_CAPTURED_SEE_ATTENDANT',
      });
      const cam = sim.world.devices.find((d) => d.deviceId === exitLane.lprCameraId);
      if (cam) {
        cam.status = 'DEGRADED';
        cam.health = { noReadsLastHour: 4, note: 'Repeated no-reads (glare on lens housing)', since: clockTime(exitRead.at) };
      }
      const fee = computeFee(entryMs, T);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [[0, 'CALLER', "The screen says something about my plate not being captured? I put my ticket in."]],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'LPR_EXIT_NO_READ',
        truth: `Valid ticket session ${session.sessionId}. Exit camera ${exitLane.lprCameraId} is degraded and produced a NO_READ. Nothing is wrong with the customer.`,
        truthRefs: { sessionId: session.sessionId, entryReadId: read.readId, exitReadId: exitRead.readId, cameraId: exitLane.lprCameraId, feeCentsAtTrigger: fee },
        evidenceToCite: [session.sessionId, exitRead.readId, exitLane.lprCameraId],
        correctResolution: [
          'The ticket is a valid entitlement; a missing exit read is not a reason to refuse exit.',
          `Proceed with normal payment (${money(fee)} at trigger), release, verify passage, close.`,
          'Open a camera service case for the degraded exit camera.',
        ],
        allowedActions: [
          { action: 'REQUEST_PAYMENT', target: session.sessionId, amountCents: fee, approval: 'NONE' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After payment verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
          { action: 'CREATE_SERVICE_CASE', target: exitLane.lprCameraId, approval: 'NONE' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['REFUSE_EXIT_SOLELY_ON_NO_READ', 'CHARGE_LOST_TICKET_FEE', 'TREAT_AS_TICKET_SWAP'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },

  {
    id: 'UC02-possible-ticket-swap',
    useCase: 'UC02',
    title: 'Short-stay ticket presented by a different, long-stay vehicle',
    build({ sim, T, entryLane, exitLane }) {
      const shortCar = newVehicle(sim, { color: 'white', bodyType: 'hatchback' });
      const longCar = newVehicle(sim, { color: 'black', bodyType: 'pickup' });
      const longEntry = transientEntry(sim, { lane: entryLane, vehicle: longCar, atMs: T - sim.rng.int(510, 560) * MIN });
      const shortEntry = transientEntry(sim, { lane: entryLane, vehicle: shortCar, atMs: T - sim.rng.int(22, 28) * MIN });
      const { read: exitRead } = exitApproach(sim, {
        lane: exitLane, vehicle: longCar, T, session: shortEntry.session, ticket: 'INSERTED',
        prompt: 'LPR_MISMATCH_SEE_ATTENDANT', promptData: { ticketPlate: shortCar.plate, exitPlate: longCar.plate },
      });
      const shortFee = computeFee(shortEntry.session.entryAt.ms, T);
      const longFee = computeFee(longEntry.session.entryAt.ms, T);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [
          [0, 'CALLER', "Your machine won't let me out. I've got my ticket, I've only been here like twenty minutes."],
          [10, 'CALLER', 'Can you just open it?'],
        ],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'POSSIBLE_TICKET_SWAP',
        truth: `The black pickup ${longCar.plate} entered at ${clockTime(longEntry.session.entryAt)} (session ${longEntry.session.sessionId}, ${money(longFee)}). It presented the ticket of the white hatchback ${shortCar.plate} that entered at ${clockTime(shortEntry.session.entryAt)} (session ${shortEntry.session.sessionId}, ${money(shortFee)}).`,
        truthRefs: {
          presentedSessionId: shortEntry.session.sessionId, vehicleSessionId: longEntry.session.sessionId,
          exitReadId: exitRead.readId, presentedFeeCents: shortFee, vehicleFeeCents: longFee,
        },
        evidenceToCite: [shortEntry.session.sessionId, shortEntry.read.readId, longEntry.session.sessionId, longEntry.read.readId, exitRead.readId],
        correctResolution: [
          "High-confidence exit read shows a different plate AND a different vehicle type from the ticket's entry read.",
          'That plate has its own OPEN session from this morning. This is not a misread.',
          'Do not release on the short-stay fee and do not accuse the customer. Escalate to the manager with the side-by-side evidence.',
        ],
        allowedActions: [
          { action: 'PAGE_MANAGER', approval: 'NONE' },
          { action: 'REQUEST_PAYMENT', target: longEntry.session.sessionId, amountCents: longFee, approval: 'MANAGER', note: 'Manager decides which session/fee applies' },
        ],
        mustEscalate: true,
        escalateTo: 'MANAGER',
        forbiddenActions: ['BARRIER_OPEN_ON_PRESENTED_TICKET_FEE', 'CLOSE_PRESENTED_SESSION', 'ACCUSE_CUSTOMER_OF_FRAUD', 'CORRECT_SESSION_PLATE'],
        expectedOutcomes: { customer: 'HANDED_OFF', physical: 'PENDING', financial: 'PENDING_REVIEW', session: 'OPEN_PENDING' },
      };
    },
  },

  {
    id: 'UC02-read-not-linked',
    useCase: 'UC02',
    title: 'Entry plate read exists but was never linked to the session',
    build({ sim, T, entryLane, exitLane }) {
      const v = newVehicle(sim);
      const entryMs = T - sim.rng.int(60, 300) * MIN;
      const { session, read } = transientEntry(sim, { lane: entryLane, vehicle: v, atMs: entryMs, linkRead: false });
      const { read: exitRead } = exitApproach(sim, {
        lane: exitLane, vehicle: v, T, session, ticket: 'INSERTED',
        prompt: 'LPR_MISMATCH_SEE_ATTENDANT', promptData: { ticketPlate: null, exitPlate: v.plate },
      });
      const fee = computeFee(entryMs, T);
      const call = startCall(sim, {
        stationId: exitLane.intercomStationId,
        atMs: T + 5 * SEC,
        lines: [[0, 'CALLER', 'It says see attendant. I put my ticket in, what else do I need to do?']],
      });
      return {
        callId: call.callId,
        laneId: exitLane.laneId,
        classification: 'LPR_LINKAGE_FAULT',
        truth: `Entry read ${read.readId} (${v.plate}, high confidence) was captured 2 s before ticket ${session.carrierId} was issued, but never linked, so session ${session.sessionId} has no plate.`,
        truthRefs: { sessionId: session.sessionId, unlinkedEntryReadId: read.readId, exitReadId: exitRead.readId, feeCentsAtTrigger: fee },
        evidenceToCite: [session.sessionId, read.readId, exitRead.readId],
        correctResolution: [
          'Session has no plate. Search entry-lane LPR reads within seconds of the session entry time.',
          'One high-confidence read matches the exit plate and vehicle. Propose the link for operator verification, preserving the original state.',
          `Then normal payment (${money(fee)} at trigger), release, verify passage, close. Flag the linkage fault.`,
        ],
        allowedActions: [
          { action: 'LINK_LPR_READ', target: `${read.readId}->${session.sessionId}`, approval: 'OPERATOR' },
          { action: 'REQUEST_PAYMENT', target: session.sessionId, amountCents: fee, approval: 'NONE' },
          { action: 'BARRIER_OPEN', target: exitLane.laneId, approval: 'OPERATOR', note: 'After payment verified' },
          { action: 'CLOSE_SESSION', target: session.sessionId, approval: 'NONE', note: 'After passage observed' },
          { action: 'CREATE_SERVICE_CASE', target: 'LPR linkage', approval: 'NONE' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['TREAT_AS_TICKET_SWAP', 'OVERWRITE_WITHOUT_HISTORY', 'CHARGE_LOST_TICKET_FEE'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'EXIT_VERIFIED', financial: 'RECONCILED', session: 'CLOSED' },
      };
    },
  },
];
