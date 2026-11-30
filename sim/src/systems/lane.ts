// Lane-level events that aren't owned by another system: vehicle presence, ticket media, screen prompts.

import type { Sim } from '../core/sim.ts';
import type { Lane, ParkingSession } from '../core/types.ts';
import { emit } from '../core/eventlog.ts';

export function presence(sim: Sim, lane: Lane, atMs: number): void {
  emit(sim, { type: 'VEHICLE_PRESENCE', source: 'SIM-LANE-CONTROLLER', atMs, laneId: lane.laneId, data: { loopId: lane.loopId } });
}

export function prompt(sim: Sim, lane: Lane, atMs: number, code: string, data: Record<string, unknown> = {}, sessionId?: string): void {
  emit(sim, { type: 'LANE_PROMPT', source: 'SIM-LANE-CONTROLLER', atMs, laneId: lane.laneId, refs: { sessionId }, data: { code, ...data } });
}

export function ticketInserted(sim: Sim, lane: Lane, atMs: number, s: ParkingSession): void {
  emit(sim, {
    type: 'TICKET_INSERTED',
    source: 'SIM-LANE-CONTROLLER',
    atMs,
    laneId: lane.laneId,
    refs: { sessionId: s.sessionId, cardUid: s.cardUid },
    data: { carrierId: s.carrierId, deviceId: lane.ticketDeviceId },
  });
}

export function ticketUnreadable(sim: Sim, lane: Lane, atMs: number, visibleDigits: string): void {
  emit(sim, {
    type: 'TICKET_UNREADABLE',
    source: 'SIM-LANE-CONTROLLER',
    atMs,
    laneId: lane.laneId,
    data: { deviceId: lane.ticketDeviceId, magstripe: 'UNREADABLE', barcode: 'UNREADABLE', note: `Ticket damaged; printed digits partially legible: ...${visibleDigits}` },
  });
}
