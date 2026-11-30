// Reusable lane flows: how a normal transient or monthly vehicle moves through the system.
// The baseline day and the exception scenarios are both built from these.

import type { Sim } from '../core/sim.ts';
import type { BarrierCommand, CpCredential, Lane, LprRead, ParkingSession, Vehicle } from '../core/types.ts';
import { SEC, stamp } from '../core/clock.ts';
import { emit } from '../core/eventlog.ts';
import { recordRead } from '../systems/lpr.ts';
import type { ReadOverride, ReadQuality } from '../systems/lpr.ts';
import { closeSession, createSession } from '../systems/sessions.ts';
import { openBarrier } from '../systems/gate.ts';
import type { PassageMode } from '../systems/gate.ts';
import { presence, prompt, ticketInserted } from '../systems/lane.ts';
import { computeFee } from '../systems/tariff.ts';
import { cardAttempt, postPayment } from '../systems/payments.ts';
import { evaluateAtLane } from '../systems/contracts.ts';

/** Vehicle pulls a ticket and enters. linkRead=false simulates an LPR-to-session linkage fault. */
export function transientEntry(
  sim: Sim,
  o: { lane: Lane; vehicle: Vehicle; atMs: number; lpr?: ReadQuality; lprOverride?: ReadOverride; linkRead?: boolean },
): { session: ParkingSession; read: LprRead } {
  presence(sim, o.lane, o.atMs - 3 * SEC);
  const read = recordRead(sim, { lane: o.lane, atMs: o.atMs - 2 * SEC, vehicle: o.vehicle, quality: o.lpr, override: o.lprOverride });
  const link = o.linkRead ?? true;
  const session = createSession(sim, {
    laneId: o.lane.laneId,
    atMs: o.atMs,
    carrierType: 'TICKET',
    plate: link ? read.plate : null,
    plateState: link ? read.plateState : null,
    lprEntryReadId: link ? read.readId : null,
  });
  if (link) read.linkedSessionId = session.sessionId;
  openBarrier(sim, { lane: o.lane, atMs: o.atMs + 1500, requestedBy: 'LANE_LOGIC', reason: 'TICKET_ISSUED', refs: { sessionId: session.sessionId } });
  return { session, read };
}

/** Normal paid exit: ticket in, card payment SUCCESS, barrier, passage, session closed. */
export function transientExitPaid(
  sim: Sim,
  o: { lane: Lane; session: ParkingSession; vehicle: Vehicle; atMs: number; passage?: PassageMode },
): { read: LprRead; cmd: BarrierCommand } {
  presence(sim, o.lane, o.atMs - 5 * SEC);
  const read = recordRead(sim, { lane: o.lane, atMs: o.atMs - 4 * SEC, vehicle: o.vehicle, linkedSessionId: o.session.sessionId });
  ticketInserted(sim, o.lane, o.atMs, o.session);
  const fee = computeFee(o.session.entryAt.ms, o.atMs);
  o.session.feeCents = fee;
  let t = o.atMs + 2 * SEC;
  if (fee > 0) {
    prompt(sim, o.lane, o.atMs + 1 * SEC, 'PAYMENT_REQUIRED', { amountCents: fee }, o.session.sessionId);
    const [p] = cardAttempt(sim, { lane: o.lane, sessionId: o.session.sessionId, amountCents: fee, atMs: o.atMs + 6 * SEC, outcome: 'SUCCESS' });
    postPayment(sim, p, o.session, o.atMs + 9500);
    t = o.atMs + 10 * SEC;
  } else {
    o.session.status = 'PAID';
  }
  const cmd = openBarrier(sim, {
    lane: o.lane,
    atMs: t,
    requestedBy: 'LANE_LOGIC',
    reason: fee > 0 ? 'PAID' : 'WITHIN_GRACE',
    passage: o.passage,
    refs: { sessionId: o.session.sessionId },
  });
  const firstPassage = sim.world.gate.passages.find((p) => p.passageId === cmd.passageIds[0]);
  if (firstPassage) closeSession(sim, o.session, { laneId: o.lane.laneId, atMs: firstPassage.at.ms + 500, by: 'LANE_LOGIC', passageId: firstPassage.passageId });
  return { read, cmd };
}

/** Monthly credential presented at a lane. Lane decides from its cache. */
export function monthlyAccess(
  sim: Sim,
  o: { lane: Lane; credential: CpCredential; vehicle: Vehicle; atMs: number },
): { granted: boolean; reasonCode: string; read: LprRead; session: ParkingSession | null } {
  const tz = sim.world.facility.tz;
  presence(sim, o.lane, o.atMs - 3 * SEC);
  const read = recordRead(sim, { lane: o.lane, atMs: o.atMs - 2 * SEC, vehicle: o.vehicle });
  emit(sim, {
    type: 'CREDENTIAL_PRESENTED',
    source: 'SIM-LANE-CONTROLLER',
    atMs: o.atMs,
    laneId: o.lane.laneId,
    refs: { credentialId: o.credential.credentialId, cardUid: o.credential.cardUid },
    data: { carrierId: o.credential.carrierId, deviceId: o.lane.credentialReaderId },
  });
  const d = evaluateAtLane(sim, o.credential, o.lane.direction);
  if (!d.granted) {
    emit(sim, {
      type: 'ACCESS_REFUSED',
      source: 'SIM-LANE-CONTROLLER',
      atMs: o.atMs + 500,
      laneId: o.lane.laneId,
      refs: { credentialId: o.credential.credentialId, cardUid: o.credential.cardUid, contractId: d.row?.contractId },
      data: {
        reasonCode: d.reasonCode,
        decidedFrom: 'LANE_CACHE',
        cachedRightStatus: d.row?.cachedRightStatus ?? null,
        cachedEffectiveTo: d.row?.cachedEffectiveTo ?? null,
        cacheSyncedAt: d.row?.syncedAt.local ?? null,
      },
    });
    prompt(sim, o.lane, o.atMs + 1 * SEC, 'ACCESS_DENIED_SEE_ATTENDANT', { reasonCode: d.reasonCode });
    return { granted: false, reasonCode: d.reasonCode, read, session: null };
  }

  emit(sim, {
    type: 'ACCESS_GRANTED',
    source: 'SIM-LANE-CONTROLLER',
    atMs: o.atMs + 500,
    laneId: o.lane.laneId,
    refs: { credentialId: o.credential.credentialId, cardUid: o.credential.cardUid, contractId: d.row?.contractId },
  });

  let session: ParkingSession | null;
  if (o.lane.direction === 'ENTRY') {
    session = createSession(sim, {
      laneId: o.lane.laneId,
      atMs: o.atMs + 1 * SEC,
      carrierType: 'MONTHLY_CARD',
      cardUid: o.credential.cardUid,
      carrierId: o.credential.carrierId,
      credentialId: o.credential.credentialId,
      plate: read.plate,
      plateState: read.plateState,
      lprEntryReadId: read.readId,
    });
    read.linkedSessionId = session.sessionId;
  } else {
    session = sim.world.sessions.find((s) => s.credentialId === o.credential.credentialId && s.status === 'OPEN') ?? null;
    if (session) read.linkedSessionId = session.sessionId;
  }

  const cmd = openBarrier(sim, { lane: o.lane, atMs: o.atMs + 1500, requestedBy: 'LANE_LOGIC', reason: 'CREDENTIAL_VALID', refs: { credentialId: o.credential.credentialId } });
  const passage = sim.world.gate.passages.find((p) => p.passageId === cmd.passageIds[0]);
  if (passage) {
    o.credential.apbState = o.lane.direction === 'ENTRY' ? 'IN' : 'OUT';
    o.credential.apbUpdatedAt = stamp(passage.at.ms, tz);
    emit(sim, {
      type: 'APB_STATE_CHANGED',
      source: 'SIM-ABACUS',
      atMs: passage.at.ms + 200,
      laneId: o.lane.laneId,
      refs: { credentialId: o.credential.credentialId, passageId: passage.passageId },
      data: { apbState: o.credential.apbState },
    });
    if (session && o.lane.direction === 'EXIT') {
      session.feeCents = 0;
      closeSession(sim, session, { laneId: o.lane.laneId, atMs: passage.at.ms + 500, by: 'LANE_LOGIC', passageId: passage.passageId });
    }
  }
  return { granted: true, reasonCode: 'OK', read, session };
}
