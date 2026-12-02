// Chat simulator: the user picks a situation, we generate a fresh world (new random seed) with only that
// exception injected, and brief the user on who they are and what to say. The answer key stays on the
// server; the agent never sees it.

import { randomInt } from 'node:crypto';
import type { World } from '../core/types.ts';
import { generateWorld } from '../seed/generate.ts';
import { ALL_SCENARIOS } from '../seed/scenarios/index.ts';
import type { Expected } from '../seed/scenarios/common.ts';
import { loadSop } from './orchestrator.ts';

export interface CatalogItem {
  scenarioId: string;
  title: string;
}

export interface CatalogGroup {
  useCase: string;
  name: string;
  scenarios: CatalogItem[];
}

/** "UC01 Lost or unreadable ticket (W02)" -> "Lost or unreadable ticket" */
export function useCaseName(useCase: string): string {
  return loadSop(useCase).workflow.replace(/^UC\d+\s+/, '').replace(/\s*\(.*\)\s*$/, '');
}

export function catalog(): CatalogGroup[] {
  const groups = new Map<string, CatalogGroup>();
  for (const f of ALL_SCENARIOS) {
    let g = groups.get(f.useCase);
    if (!g) groups.set(f.useCase, (g = { useCase: f.useCase, name: useCaseName(f.useCase), scenarios: [] }));
    g.scenarios.push({ scenarioId: f.id, title: f.title });
  }
  return [...groups.values()];
}

export interface Prepared {
  simId: string;
  seed: number;
  world: World; // pristine copy: every call (and every restart) runs on a clone
  expected: Expected;
  brief: Brief;
}

export interface Brief {
  simId: string;
  seed: number;
  scenarioId: string;
  useCase: string;
  useCaseName: string;
  title: string;
  facility: { name: string; lanes: number };
  place: { laneName: string; direction: string; time: string };
  driver: { plate: string; vehicle: string } | null; // null: on foot / no vehicle
  opening: string; // suggested first message
  details: string[]; // more things the driver can say when asked
  seeded: { label: string; value: number }[];
}

/** The vehicle the user is "driving": from the answer key, falling back to the reads at the lane. */
function driverOf(world: World, e: Expected): Brief['driver'] {
  const r = e.truthRefs as Record<string, unknown>;
  const sessionId = [r.trueSessionId, r.vehicleSessionId, r.sessionId, r.actualSessionId, r.morningSessionId].find((x) => typeof x === 'string') as string | undefined;
  const session = sessionId ? world.sessions.find((s) => s.sessionId === sessionId) : undefined;
  const exitRead = typeof r.exitReadId === 'string' ? world.lprReads.find((x) => x.readId === r.exitReadId) : undefined;
  let plate = (typeof r.truePlate === 'string' ? r.truePlate : null) ?? session?.plate ?? exitRead?.plate ?? null;
  let vehicle = '';
  if (!plate && typeof r.credentialId === 'string') {
    const v = world.contractParker.contracts.find((c) => c.credentialIds.includes(r.credentialId as string) && c.vehicles.length)?.vehicles[0];
    if (v) {
      plate = v.plate;
      vehicle = [v.color, v.make].filter(Boolean).join(' ');
    }
  }
  if (!plate) return null;
  if (!vehicle) vehicle = world.lprReads.find((x) => x.plate === plate)?.vehicleDescriptor ?? exitRead?.vehicleDescriptor ?? 'vehicle';
  return { plate, vehicle };
}

export function prepareSim(scenarioId?: string): Prepared {
  const factory = scenarioId ? ALL_SCENARIOS.find((f) => f.id === scenarioId) : ALL_SCENARIOS[randomInt(ALL_SCENARIOS.length)];
  if (!factory) throw new Error(`Unknown situation ${scenarioId}`);
  const seed = randomInt(1, 2 ** 31 - 1);
  const { world, scenarios } = generateWorld(seed, 'lab', [factory.id]);
  const expected = scenarios[0];
  const call = world.calls.find((c) => c.callId === expected.trigger.callId)!;
  const lane = world.facility.lanes.find((l) => l.laneId === expected.trigger.laneId);
  const said = call.transcript.filter((l) => l.speaker === 'CALLER').map((l) => l.text);
  const simId = `SIM-${seed.toString(36).toUpperCase()}`;
  const brief: Brief = {
    simId, seed, scenarioId: factory.id, useCase: factory.useCase, useCaseName: useCaseName(factory.useCase), title: factory.title,
    facility: { name: world.facility.name.replace(/\s*\((?:fictional|simulated)\)/gi, ''), lanes: world.facility.lanes.length },
    place: { laneName: lane?.name ?? expected.trigger.laneId, direction: lane?.direction ?? '', time: call.startedAt.local.slice(11, 16) },
    driver: driverOf(world, expected),
    opening: said[0] ?? 'Hi, I need some help at the gate.',
    details: said.slice(1),
    seeded: [
      { label: 'parking sessions', value: world.sessions.length },
      { label: 'plate camera reads', value: world.lprReads.length },
      { label: 'card payments', value: world.payments.length },
      { label: 'monthly contracts', value: world.contractParker.contracts.length },
      { label: 'system events', value: world.events.length },
    ],
  };
  return { simId, seed, world, expected, brief };
}

