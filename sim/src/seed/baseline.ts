// A normal operating day: transient and monthly traffic with no exceptions.
// Exceptions are injected separately by the scenario modules.

import type { Sim } from '../core/sim.ts';
import { at } from '../core/sim.ts';
import { MIN, SEC } from '../core/clock.ts';
import { lanesBy } from '../systems/facility.ts';
import { newVehicle } from '../systems/vehicles.ts';
import { createMonthly } from '../systems/contracts.ts';
import { monthlyAccess, transientEntry, transientExitPaid } from './flows.ts';

export interface BaselineOpts {
  transients: number;
  monthlies: number;
  isReserved: (ms: number) => boolean;
}

export function generateBaseline(sim: Sim, o: BaselineOpts): { transientSessions: number; monthlyContracts: number } {
  const entries = lanesBy(sim.world.facility, 'ENTRY');
  const exits = lanesBy(sim.world.facility, 'EXIT');
  const nowMs = sim.world.meta.now.ms;
  const free = (ms: number) => {
    while (o.isReserved(ms)) ms += 30 * SEC;
    return ms;
  };
  const randomTime = (from: string, to: string) => Math.floor(sim.rng.int(at(sim, from), at(sim, to)) / SEC) * SEC;

  // --- Monthly parkers (Contract Parker) ---
  for (let i = 0; i < o.monthlies; i++) {
    const r = sim.rng.next();
    if (r < 0.84) {
      const m = createMonthly(sim, { accountType: sim.rng.chance(0.2) ? 'CORPORATE' : 'INDIVIDUAL' });
      if (!sim.rng.chance(0.8)) continue;
      const entryMs = free(randomTime('06:30:00', '09:30:00'));
      monthlyAccess(sim, { lane: sim.rng.pick(entries), credential: m.credential, vehicle: m.vehicle, atMs: entryMs });
      if (sim.rng.chance(0.7)) {
        const exitMs = free(randomTime('15:30:00', '18:20:00'));
        if (exitMs < nowMs - 2 * MIN) monthlyAccess(sim, { lane: sim.rng.pick(exits), credential: m.credential, vehicle: m.vehicle, atMs: exitMs });
      }
    } else if (r < 0.92) {
      createMonthly(sim, { rightStatus: 'EXPIRED', statusReason: 'NOT_RENEWED', statusSince: '2026-11-01', effectiveFrom: '2026-10-01', effectiveTo: '2026-10-31', billingStatus: 'ENDED' });
    } else {
      createMonthly(sim, { rightStatus: 'SUSPENDED', statusReason: 'BILLING_PAST_DUE', statusSince: '2026-11-10', billingStatus: 'PAST_DUE' });
    }
  }

  // --- Transient parkers ---
  let made = 0;
  for (let i = 0; i < o.transients; i++) {
    const v = newVehicle(sim);
    const entryMs = free(randomTime('06:00:00', '17:45:00'));
    const r = sim.rng.next();
    const stayMin = r < 0.15 ? sim.rng.int(5, 14) : r < 0.7 ? sim.rng.int(20, 180) : sim.rng.int(180, 480);
    const exitMs = free(entryMs + stayMin * MIN + sim.rng.int(0, 59) * SEC);
    const { session } = transientEntry(sim, {
      lane: sim.rng.pick(entries),
      vehicle: v,
      atMs: entryMs,
      lpr: sim.rng.chance(0.04) ? 'LOW_CONFIDENCE' : 'NORMAL',
    });
    made++;
    if (exitMs < nowMs - 2 * MIN) transientExitPaid(sim, { lane: sim.rng.pick(exits), session, vehicle: v, atMs: exitMs });
  }
  return { transientSessions: made, monthlyContracts: o.monthlies };
}
