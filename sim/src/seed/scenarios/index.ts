import type { Sim } from '../../core/sim.ts';
import type { Expected, ScenarioFactory } from './common.ts';
import { lanesBy } from '../../systems/facility.ts';
import { UC01, UC01_PAID } from './uc01.ts';
import { UC02 } from './uc02.ts';
import { UC03 } from './uc03.ts';
import { UC04 } from './uc04.ts';
import { UC05 } from './uc05.ts';

export const ALL_SCENARIOS: ScenarioFactory[] = [...UC01, ...UC02, ...UC03, ...UC04, ...UC05, ...UC01_PAID]; // UC01_PAID last: keeps the original slots

export function runScenario(sim: Sim, f: ScenarioFactory, T: number): Expected {
  const entryLane = sim.rng.pick(lanesBy(sim.world.facility, 'ENTRY'));
  const exitLane = sim.rng.pick(lanesBy(sim.world.facility, 'EXIT'));
  const { callId, laneId, ...rest } = f.build({ sim, T, entryLane, exitLane });
  const call = sim.world.calls.find((c) => c.callId === callId);
  if (!call) throw new Error(`Scenario ${f.id} did not create call ${callId}`);
  return {
    scenarioId: f.id,
    useCase: f.useCase,
    title: f.title,
    ruleRef: `rules/${f.useCase.toLowerCase()}.json`,
    trigger: { callId, stationId: call.stationId, configuredLaneId: call.configuredLaneId, laneId, at: call.startedAt },
    ...rest,
  };
}
