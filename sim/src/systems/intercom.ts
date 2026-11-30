// Intercom call stations. Text only: each call carries a scripted caller transcript.

import type { Sim } from '../core/sim.ts';
import type { Call, TranscriptLine } from '../core/types.ts';
import { SEC, stamp } from '../core/clock.ts';
import { emit } from '../core/eventlog.ts';

export type Line = [offsetSec: number, speaker: TranscriptLine['speaker'], text: string];

export function startCall(sim: Sim, o: { stationId: string; atMs: number; lines: Line[] }): Call {
  const station = sim.world.facility.intercomStations.find((s) => s.stationId === o.stationId);
  if (!station) throw new Error(`Unknown intercom station ${o.stationId}`);
  const tz = sim.world.facility.tz;
  const callId = sim.ids.next('CALL');
  const lastOffset = o.lines.length ? o.lines[o.lines.length - 1][0] : 0;
  const call: Call = {
    callId,
    stationId: station.stationId,
    configuredLaneId: station.configuredLaneId,
    startedAt: stamp(o.atMs, tz),
    endedAt: stamp(o.atMs + (lastOffset + 8) * SEC, tz),
    channel: 'INTERCOM',
    mediaRef: `sim-audio://${callId} (text only; no audio generated)`,
    transcript: o.lines.map(([offsetSec, speaker, text]) => ({ offsetSec, speaker, text })),
  };
  sim.world.calls.push(call);
  emit(sim, {
    type: 'CALL_STARTED',
    source: 'SIM-INTERCOM',
    atMs: o.atMs,
    laneId: station.configuredLaneId,
    refs: { callId, stationId: station.stationId },
    data: { configuredLaneId: station.configuredLaneId },
  });
  emit(sim, {
    type: 'CALL_ENDED',
    source: 'SIM-INTERCOM',
    atMs: call.endedAt.ms,
    laneId: station.configuredLaneId,
    refs: { callId, stationId: station.stationId },
  });
  return call;
}
