import type { Sim } from './sim.ts';
import type { SimEvent } from './types.ts';
import { stamp } from './clock.ts';

export interface EmitInput {
  type: string;
  source: string;
  atMs: number;
  laneId?: string | null;
  refs?: Record<string, string | null | undefined>;
  data?: Record<string, unknown>;
  ingestDelayMs?: number;
}

export function emit(sim: Sim, e: EmitInput): SimEvent {
  const tz = sim.world.facility.tz;
  const refs: Record<string, string> = {};
  for (const [k, v] of Object.entries(e.refs ?? {})) if (v != null) refs[k] = v;
  const ev: SimEvent = {
    eventId: '',
    sourceEventId: sim.ids.next('SRC', 7),
    type: e.type,
    source: e.source,
    laneId: e.laneId ?? null,
    occurredAt: stamp(e.atMs, tz),
    ingestedAt: stamp(e.atMs + (e.ingestDelayMs ?? 200), tz),
    refs,
    data: e.data ?? {},
  };
  // During seeding, envelope ids are assigned in ingestion order by finalizeEvents().
  if (sim.world.meta.phase === 'RUNTIME') ev.eventId = sim.ids.next('EV', 7);
  sim.world.events.push(ev);
  return ev;
}

/** Order the seeded log by ingestion time (late events land out of order) and assign envelope ids. */
export function finalizeEvents(sim: Sim): void {
  const evs = sim.world.events;
  evs.sort(
    (a, b) =>
      a.ingestedAt.ms - b.ingestedAt.ms ||
      a.occurredAt.ms - b.occurredAt.ms ||
      (a.sourceEventId < b.sourceEventId ? -1 : a.sourceEventId > b.sourceEventId ? 1 : 0),
  );
  for (const ev of evs) ev.eventId = sim.ids.next('EV', 7);
}
