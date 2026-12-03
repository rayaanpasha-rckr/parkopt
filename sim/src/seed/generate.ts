// Builds a complete, deterministic world: baseline day + injected exception scenarios + data-quality faults.

import type { Profile, World } from '../core/types.ts';
import type { Expected } from './scenarios/common.ts';
import { BUSINESS_DATE, DEFAULT_TZ, MIN, SEC, localToMs, stamp } from '../core/clock.ts';
import { at, createSim, fork } from '../core/sim.ts';
import type { Sim } from '../core/sim.ts';
import { emit, finalizeEvents } from '../core/eventlog.ts';
import { buildFacility } from '../systems/facility.ts';
import { TARIFF } from '../systems/tariff.ts';
import { buildStaff } from '../systems/staff.ts';
import { defaultSyncMs } from '../systems/contracts.ts';
import { generateBaseline } from './baseline.ts';
import { ALL_SCENARIOS, runScenario } from './scenarios/index.ts';

export const SIM_VERSION = '0.1.0';
export const NOW_TIME = '18:30:00';
export const FIRST_SLOT = '17:00:00';
export const SLOT_SPACING_MS = 4 * MIN;

export interface DataQualityNote {
  kind: 'DUPLICATE_DELIVERY' | 'LATE_INGESTION';
  sourceEventId: string;
  type: string;
  detail: string;
}

export interface GenerateResult {
  world: World;
  scenarios: Expected[];
  dataQuality: DataQualityNote[];
}

/**
 * `only` limits the injected exceptions to the given scenario ids (the chat simulator injects just the
 * one situation the user picked). Omitted: every scenario, as written to data/.
 */
export function generateWorld(seed = 42, profile: Profile = 'lab', only?: string[]): GenerateResult {
  const factories = only ? ALL_SCENARIOS.filter((f) => only.includes(f.id)) : ALL_SCENARIOS;
  if (only && factories.length !== new Set(only).size) throw new Error(`Unknown scenario in: ${only.join(', ')}`);
  const tz = DEFAULT_TZ;
  const { facility, devices } = buildFacility(profile, tz);
  const world: World = {
    meta: {
      simVersion: SIM_VERSION,
      label: 'SIMULATED DATA - NOT REAL. ParkOptimal DESIGNA POC development only.',
      seed,
      profile,
      businessDate: BUSINESS_DATE,
      tz,
      now: stamp(localToMs(BUSINESS_DATE, NOW_TIME, tz), tz),
      phase: 'SEEDING',
      counters: {},
    },
    facility,
    devices,
    tariff: TARIFF,
    sessions: [],
    lprReads: [],
    payments: [],
    contractParker: { accounts: [], contracts: [], credentials: [], laneCache: [] },
    gate: { commands: [], passages: [] },
    calls: [],
    staff: buildStaff(),
    pages: [],
    actions: [],
    events: [],
  };
  const sim = createSim(world);

  // Scenario trigger slots, 4 minutes apart from 17:00. Baseline traffic avoids +/-90 s around each.
  const first = at(sim, FIRST_SLOT);
  const slots = factories.map((_, i) => first + i * SLOT_SPACING_MS);
  // Background cars stay clear of each situation: its lane events start up to ~110 s before the slot, and a background
  // exit takes ~25 s, so nothing may start from 150 s before to 90 s after (two cars never share one barrier).
  const isReserved = (ms: number) => slots.some((s) => ms > s - 150 * SEC && ms < s + 90 * SEC);

  const size = profile === 'lab' ? { transients: 40, monthlies: 12 } : { transients: 160, monthlies: 48 };
  generateBaseline(fork(sim, 'baseline'), { ...size, isReserved });

  const scenarios = factories.map((f, i) => runScenario(fork(sim, `scenario:${f.id}`), f, slots[i]));

  emitNightlySync(sim);
  const dataQuality = injectDataQuality(fork(sim, 'data-quality'), first - 30 * MIN);

  finalizeEvents(sim);
  world.meta.phase = 'RUNTIME';
  return { world, scenarios, dataQuality };
}

/** 05:00 Contract Parker -> lane cache sync job; rows not refreshed by it are reported as failed. */
function emitNightlySync(sim: Sim): void {
  const syncMs = defaultSyncMs(sim);
  const rows = sim.world.contractParker.laneCache;
  const failed = rows.filter((r) => r.syncedAt.ms < syncMs).map((r) => r.credentialId);
  emit(sim, {
    type: 'CP_LANE_CACHE_SYNC',
    source: 'SIM-CONTRACT-PARKER',
    atMs: syncMs + 4 * MIN,
    data: { recordsAttempted: rows.length, recordsSynced: rows.length - failed.length, recordsFailed: failed.length, failedCredentialIds: failed },
  });
}

/** Duplicate deliveries and late-ingested events in the baseline part of the log (before `beforeMs`). */
function injectDataQuality(sim: Sim, beforeMs: number): DataQualityNote[] {
  const notes: DataQualityNote[] = [];
  const pool = sim.world.events.filter((e) => e.occurredAt.ms < beforeMs && (e.type === 'VEHICLE_PASSAGE' || e.type === 'LPR_READ'));
  if (pool.length < 4) return notes;
  const picked = new Set<number>();
  while (picked.size < 4) picked.add(sim.rng.int(0, pool.length - 1));
  const [a, b, c, d] = [...picked].map((i) => pool[i]);
  const tz = sim.world.facility.tz;
  for (const e of [a, b]) {
    sim.world.events.push({ ...e, refs: { ...e.refs }, data: { ...e.data }, ingestedAt: stamp(e.ingestedAt.ms + 1500, tz) });
    notes.push({ kind: 'DUPLICATE_DELIVERY', sourceEventId: e.sourceEventId, type: e.type, detail: 'Same sourceEventId delivered twice, 1.5 s apart.' });
  }
  for (const e of [c, d]) {
    e.ingestedAt = stamp(e.occurredAt.ms + 12 * MIN, tz);
    notes.push({ kind: 'LATE_INGESTION', sourceEventId: e.sourceEventId, type: e.type, detail: 'Ingested 12 minutes after it occurred (appears out of order in the log).' });
  }
  return notes;
}
