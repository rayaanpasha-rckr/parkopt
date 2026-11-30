import type { World } from './types.ts';
import { Rng } from './rng.ts';
import { Ids } from './ids.ts';
import { localToMs } from './clock.ts';

/** Generator/runtime context: the world plus a random stream and the shared id counters. */
export interface Sim {
  world: World;
  rng: Rng;
  ids: Ids;
  seed: number;
  usedPlates: Set<string>;
}

export function createSim(world: World, label = 'root'): Sim {
  const plates = new Set<string>();
  for (const s of world.sessions) if (s.plate) plates.add(s.plate);
  for (const c of world.contractParker.contracts) for (const v of c.vehicles) plates.add(v.plate);
  return {
    world,
    rng: Rng.from(world.meta.seed, label),
    ids: new Ids(world.meta.counters),
    seed: world.meta.seed,
    usedPlates: plates,
  };
}

/** Same world and id counters, independent random stream. */
export function fork(sim: Sim, label: string): Sim {
  return { ...sim, rng: Rng.from(sim.seed, label) };
}

/** Local wall time on the business date -> ms. */
export function at(sim: Sim, time: string): number {
  return localToMs(sim.world.meta.businessDate, time, sim.world.facility.tz);
}

export function tz(sim: Sim): string {
  return sim.world.facility.tz;
}
