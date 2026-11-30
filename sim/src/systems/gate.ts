// Lane controller: barrier commands, acknowledgements, and independent loop-detector passage.
// A command acknowledgement is never treated as proof of passage.

import type { Sim } from '../core/sim.ts';
import type { BarrierCommand, Lane, Passage } from '../core/types.ts';
import { SEC, stamp } from '../core/clock.ts';
import { emit } from '../core/eventlog.ts';

export type PassageMode = 'NORMAL' | 'NONE' | 'TAILGATE';

function addPassage(sim: Sim, lane: Lane, atMs: number, commandId: string | null): Passage {
  const p: Passage = {
    passageId: sim.ids.next('PSG'),
    loopId: lane.loopId,
    laneId: lane.laneId,
    direction: lane.direction,
    at: stamp(atMs, sim.world.facility.tz),
    commandId,
  };
  sim.world.gate.passages.push(p);
  emit(sim, {
    type: 'VEHICLE_PASSAGE',
    source: 'SIM-LANE-CONTROLLER',
    atMs,
    laneId: lane.laneId,
    refs: { passageId: p.passageId, commandId: commandId ?? undefined },
    data: { loopId: lane.loopId, direction: lane.direction },
  });
  return p;
}

export function openBarrier(
  sim: Sim,
  o: {
    lane: Lane;
    atMs: number;
    requestedBy: string;
    approvedBy?: string | null;
    reason: string;
    actionId?: string | null;
    passage?: PassageMode;
    refs?: Record<string, string | undefined>;
  },
): BarrierCommand {
  const tz = sim.world.facility.tz;
  const dev = sim.world.devices.find((d) => d.deviceId === o.lane.barrierId);
  const fault = dev?._simFault ?? null;
  const cmd: BarrierCommand = {
    commandId: sim.ids.next('BCMD'),
    actionId: o.actionId ?? null,
    laneId: o.lane.laneId,
    barrierId: o.lane.barrierId,
    requestedBy: o.requestedBy,
    approvedBy: o.approvedBy ?? null,
    reason: o.reason,
    requestedAt: stamp(o.atMs, tz),
    ack: { result: fault === 'NACK' ? 'NACK' : 'ACK', at: stamp(o.atMs + 400, tz) },
    passageIds: [],
  };
  sim.world.gate.commands.push(cmd);
  const refs = { commandId: cmd.commandId, actionId: cmd.actionId ?? undefined, ...(o.refs ?? {}) };
  emit(sim, {
    type: 'BARRIER_COMMAND',
    source: 'SIM-LANE-CONTROLLER',
    atMs: o.atMs,
    laneId: o.lane.laneId,
    refs,
    data: { requestedBy: cmd.requestedBy, approvedBy: cmd.approvedBy, reason: cmd.reason },
  });
  emit(sim, {
    type: 'BARRIER_ACK',
    source: 'SIM-LANE-CONTROLLER',
    atMs: o.atMs + 400,
    laneId: o.lane.laneId,
    refs: { commandId: cmd.commandId },
    data: { result: cmd.ack.result },
  });

  const mode: PassageMode = fault === 'ACK_NO_PASSAGE' ? 'NONE' : (o.passage ?? 'NORMAL');
  if (cmd.ack.result === 'ACK' && mode !== 'NONE') {
    cmd.passageIds.push(addPassage(sim, o.lane, o.atMs + 4 * SEC, cmd.commandId).passageId);
    if (mode === 'TAILGATE') cmd.passageIds.push(addPassage(sim, o.lane, o.atMs + 6500, cmd.commandId).passageId);
  }
  if (cmd.ack.result === 'ACK') {
    emit(sim, { type: 'BARRIER_CLOSED', source: 'SIM-LANE-CONTROLLER', atMs: o.atMs + 9 * SEC, laneId: o.lane.laneId, refs: { commandId: cmd.commandId } });
  }
  return cmd;
}

export function passageById(sim: Sim, id: string): Passage | undefined {
  return sim.world.gate.passages.find((p) => p.passageId === id);
}
