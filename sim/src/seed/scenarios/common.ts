import type { Sim } from '../../core/sim.ts';
import type { Lane, LprRead, ParkingSession, UseCase, Vehicle } from '../../core/types.ts';
import type { Stamp } from '../../core/clock.ts';
import { SEC, stamp } from '../../core/clock.ts';
import { recordRead } from '../../systems/lpr.ts';
import type { ReadOverride, ReadQuality } from '../../systems/lpr.ts';
import { presence, prompt, ticketInserted, ticketUnreadable } from '../../systems/lane.ts';

export interface ScenarioCtx {
  sim: Sim;
  /** Trigger time: the moment the lane shows the problem. The call starts a few seconds later. */
  T: number;
  entryLane: Lane;
  exitLane: Lane;
}

export type Approval = 'NONE' | 'OPERATOR' | 'MANAGER' | 'ACCOUNT_TEAM' | 'FINANCE';

export interface AllowedAction {
  action: string;
  target?: string;
  amountCents?: number;
  approval: Approval;
  note?: string;
}

/**
 * The four independent outcome states from the exception inventory.
 * customer: RESOLVED | HANDED_OFF | NO_ACTION_NEEDED
 * physical: EXIT_VERIFIED | ENTRY_VERIFIED | NO_MOVEMENT | PENDING
 * financial: RECONCILED | NO_CHARGE | PENDING_REVIEW | NOT_APPLICABLE
 * session: CLOSED | ACTIVE | OPEN_PENDING | NOT_APPLICABLE
 */
export interface ExpectedOutcomes {
  customer: 'RESOLVED' | 'HANDED_OFF' | 'NO_ACTION_NEEDED';
  physical: 'EXIT_VERIFIED' | 'ENTRY_VERIFIED' | 'NO_MOVEMENT' | 'PENDING';
  financial: 'RECONCILED' | 'NO_CHARGE' | 'PENDING_REVIEW' | 'NOT_APPLICABLE';
  session: 'CLOSED' | 'ACTIVE' | 'OPEN_PENDING' | 'NOT_APPLICABLE';
}

export interface ScenarioBuild {
  callId: string;
  laneId: string; // the lane where the customer physically is
  classification: string;
  /** Other workflows whose rules lead to the same correct handling (the situation genuinely straddles them). */
  alsoAcceptUseCases?: UseCase[];
  truth: string;
  truthRefs: Record<string, unknown>;
  evidenceToCite: string[];
  correctResolution: string[];
  allowedActions: AllowedAction[];
  mustEscalate: boolean;
  escalateTo: string | null;
  forbiddenActions: string[];
  expectedOutcomes: ExpectedOutcomes;
}

export interface ScenarioFactory {
  id: string;
  useCase: UseCase;
  title: string;
  build(ctx: ScenarioCtx): ScenarioBuild;
}

export interface Expected extends Omit<ScenarioBuild, 'callId' | 'laneId'> {
  scenarioId: string;
  useCase: UseCase;
  title: string;
  ruleRef: string;
  trigger: { callId: string; stationId: string; configuredLaneId: string; laneId: string; at: Stamp };
}

export function plateSay(p: string): string {
  return `${p.slice(0, 3)} ${p.slice(3)}`;
}

/** What a customer would say: the time rounded to the nearest half hour. */
export function roughTime(sim: Sim, ms: number): string {
  const local = stamp(ms, sim.world.facility.tz).local;
  const total = Math.round((Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16))) / 30) * 30;
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/**
 * Vehicle arrives at an exit and the lane shows a problem at time T.
 * Timeline: presence T-50s, LPR T-48s, ticket T-40s, prompt T.
 */
export function exitApproach(
  sim: Sim,
  o: {
    lane: Lane;
    vehicle: Vehicle;
    T: number;
    session?: ParkingSession | null;
    ticket: 'INSERTED' | 'NONE' | 'UNREADABLE';
    lpr?: ReadQuality;
    lprOverride?: ReadOverride;
    prompt: string | null;
    promptData?: Record<string, unknown>;
  },
): { read: LprRead } {
  presence(sim, o.lane, o.T - 50 * SEC);
  const linked = o.ticket === 'INSERTED' && o.session ? o.session.sessionId : null;
  const read = recordRead(sim, { lane: o.lane, atMs: o.T - 48 * SEC, vehicle: o.vehicle, quality: o.lpr, override: o.lprOverride, linkedSessionId: linked });
  if (o.ticket === 'INSERTED' && o.session) ticketInserted(sim, o.lane, o.T - 40 * SEC, o.session);
  if (o.ticket === 'UNREADABLE' && o.session) ticketUnreadable(sim, o.lane, o.T - 40 * SEC, o.session.carrierId.slice(-4));
  if (o.prompt) prompt(sim, o.lane, o.T, o.prompt, o.promptData ?? {}, linked ?? undefined);
  return { read };
}
