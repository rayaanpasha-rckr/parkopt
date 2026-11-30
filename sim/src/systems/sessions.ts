// Abacus-like ticket / parking-session system.

import type { Sim } from '../core/sim.ts';
import type { ParkingSession } from '../core/types.ts';
import { stamp } from '../core/clock.ts';
import { emit } from '../core/eventlog.ts';
import { TARIFF } from './tariff.ts';

export function newCardUid(sim: Sim): string {
  return sim.rng.hex(16);
}

export function newTicketCarrierId(sim: Sim): string {
  return '41' + sim.rng.digits(10);
}

export function addHistory(sim: Sim, s: ParkingSession, atMs: number, change: string, by: string): void {
  s.history.push({ at: stamp(atMs, sim.world.facility.tz), change, by });
}

export function createSession(
  sim: Sim,
  o: {
    laneId: string;
    atMs: number;
    carrierType: 'TICKET' | 'MONTHLY_CARD';
    cardUid?: string;
    carrierId?: string;
    plate: string | null;
    plateState: string | null;
    credentialId?: string | null;
    lprEntryReadId?: string | null;
  },
): ParkingSession {
  const s: ParkingSession = {
    sessionId: sim.ids.next('PS'),
    cardUid: o.cardUid ?? newCardUid(sim),
    carrierId: o.carrierId ?? newTicketCarrierId(sim),
    carrierType: o.carrierType,
    plate: o.plate,
    plateState: o.plateState,
    entryLaneId: o.laneId,
    entryAt: stamp(o.atMs, sim.world.facility.tz),
    exitLaneId: null,
    exitAt: null,
    status: 'OPEN',
    feeCents: null,
    paidCents: 0,
    paymentRefs: [],
    tariffVersion: TARIFF.tariffVersion,
    credentialId: o.credentialId ?? null,
    lprEntryReadId: o.lprEntryReadId ?? null,
    history: [],
  };
  addHistory(sim, s, o.atMs, 'CREATED', 'LANE_LOGIC');
  sim.world.sessions.push(s);
  emit(sim, {
    type: o.carrierType === 'TICKET' ? 'TICKET_ISSUED' : 'MONTHLY_SESSION_STARTED',
    source: 'SIM-ABACUS',
    atMs: o.atMs,
    laneId: o.laneId,
    refs: { sessionId: s.sessionId, cardUid: s.cardUid, credentialId: o.credentialId },
    data: { carrierId: s.carrierId, carrierType: s.carrierType, plate: s.plate },
  });
  return s;
}

export function closeSession(sim: Sim, s: ParkingSession, o: { laneId: string; atMs: number; by: string; passageId?: string }): void {
  s.status = 'CLOSED';
  s.exitLaneId = o.laneId;
  s.exitAt = stamp(o.atMs, sim.world.facility.tz);
  addHistory(sim, s, o.atMs, `CLOSED at ${o.laneId}`, o.by);
  emit(sim, {
    type: 'SESSION_CLOSED',
    source: 'SIM-ABACUS',
    atMs: o.atMs,
    laneId: o.laneId,
    refs: { sessionId: s.sessionId, cardUid: s.cardUid, passageId: o.passageId },
    data: { feeCents: s.feeCents, paidCents: s.paidCents, closedBy: o.by },
  });
}

export function sessionById(sim: Sim, id: string): ParkingSession {
  const s = sim.world.sessions.find((x) => x.sessionId === id);
  if (!s) throw new Error(`Unknown session ${id}`);
  return s;
}
