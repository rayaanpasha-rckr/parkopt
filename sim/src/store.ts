// Read/write the generated world and the scenario answer keys.
//   data/world.json                     - every system's records (no events)
//   data/events.jsonl                   - event log, one event per line, in ingestion order
//   data/scenarios/index.json           - public scenario list (id, time, lane, call)
//   data/scenarios/<id>/expected.json   - answer key / ground truth (keep away from the AI under test)
//   data/scenarios/_data-quality.json   - injected duplicate / late events

import fs from 'node:fs';
import path from 'node:path';
import type { World } from './core/types.ts';
import type { Expected } from './seed/scenarios/common.ts';
import type { GenerateResult } from './seed/generate.ts';

export const DATA_DIR = path.resolve(import.meta.dirname, '../data');

export function worldJson(world: World): string {
  const { events: _events, ...rest } = world;
  return JSON.stringify(rest, null, 2) + '\n';
}

export function eventsJsonl(world: World): string {
  return world.events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

export function saveGenerated(r: GenerateResult, dir = DATA_DIR): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(path.join(dir, 'scenarios'), { recursive: true, force: true });
  saveWorld(r.world, dir);
  const sdir = path.join(dir, 'scenarios');
  fs.mkdirSync(sdir, { recursive: true });
  const index = r.scenarios.map((s) => ({
    scenarioId: s.scenarioId,
    useCase: s.useCase,
    title: s.title,
    triggerAt: s.trigger.at.local,
    laneId: s.trigger.laneId,
    stationId: s.trigger.stationId,
    callId: s.trigger.callId,
  }));
  fs.writeFileSync(path.join(sdir, 'index.json'), JSON.stringify(index, null, 2) + '\n');
  for (const s of r.scenarios) {
    fs.mkdirSync(path.join(sdir, s.scenarioId), { recursive: true });
    fs.writeFileSync(path.join(sdir, s.scenarioId, 'expected.json'), JSON.stringify(s, null, 2) + '\n');
  }
  fs.writeFileSync(path.join(sdir, '_data-quality.json'), JSON.stringify(r.dataQuality, null, 2) + '\n');
}

export function saveWorld(world: World, dir = DATA_DIR): void {
  fs.writeFileSync(path.join(dir, 'world.json'), worldJson(world));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), eventsJsonl(world));
}

export function loadWorld(dir = DATA_DIR): World {
  const file = path.join(dir, 'world.json');
  if (!fs.existsSync(file)) throw new Error(`No simulated world at ${dir}. Run: node src/cli.ts seed`);
  const world = JSON.parse(fs.readFileSync(file, 'utf8')) as World;
  world.events = fs
    .readFileSync(path.join(dir, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return world;
}

export interface ScenarioIndexRow {
  scenarioId: string;
  useCase: string;
  title: string;
  triggerAt: string;
  laneId: string;
  stationId: string;
  callId: string;
}

export function loadScenarioIndex(dir = DATA_DIR): ScenarioIndexRow[] {
  return JSON.parse(fs.readFileSync(path.join(dir, 'scenarios', 'index.json'), 'utf8'));
}

export function loadExpected(id: string, dir = DATA_DIR): Expected {
  const file = path.join(dir, 'scenarios', id, 'expected.json');
  if (!fs.existsSync(file)) throw new Error(`Unknown scenario ${id}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
