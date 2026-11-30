// Contract Parker (monthly parkers) + the lane controllers' local rights cache.
// Contract Parker is authoritative; lanes decide from their cache, which can be stale.

import type { Sim } from '../core/sim.ts';
import type { CpAccount, CpContract, CpCredential, Direction, LaneCacheRow, RightStatus, Vehicle } from '../core/types.ts';
import { localToMs, stamp } from '../core/clock.ts';
import { newCardUid } from './sessions.ts';
import { newVehicle } from './vehicles.ts';

const FIRST = ['Alex', 'Jordan', 'Taylor', 'Sam', 'Chris', 'Morgan', 'Jamie', 'Riley', 'Casey', 'Avery', 'Drew', 'Quinn', 'Reese', 'Skyler', 'Cameron', 'Devon'];
const LAST = ['Nguyen', 'Patel', 'Garcia', 'Smith', 'Johnson', 'Kim', 'Martinez', 'Brown', 'Davis', 'Lopez', 'Wilson', 'Clark', 'Lewis', 'Walker', 'Young', 'Hall'];

export function fakePersonName(sim: Sim): string {
  return `${sim.rng.pick(FIRST)} ${sim.rng.pick(LAST)}`;
}

function cp(sim: Sim) {
  return sim.world.contractParker;
}

/** Default cache sync time: 05:00 on the business date (nightly job). */
export function defaultSyncMs(sim: Sim): number {
  return localToMs(sim.world.meta.businessDate, '05:00:00', sim.world.facility.tz);
}

export function createAccount(sim: Sim, o: { name?: string; type?: 'INDIVIDUAL' | 'CORPORATE' } = {}): CpAccount {
  const a: CpAccount = {
    accountId: sim.ids.next('ACC'),
    name: o.name ?? fakePersonName(sim),
    type: o.type ?? 'INDIVIDUAL',
    contactRef: `contact-ref-sim-${sim.rng.hex(6).toLowerCase()}`,
  };
  cp(sim).accounts.push(a);
  return a;
}

export function createCredential(sim: Sim): CpCredential {
  const c: CpCredential = {
    credentialId: sim.ids.next('CRD'),
    cardUid: newCardUid(sim),
    carrierId: '77' + sim.rng.digits(8),
    carrierType: 'MONTHLY_CARD',
    contractIds: [],
    apbState: 'OUT',
    apbUpdatedAt: null,
  };
  cp(sim).credentials.push(c);
  return c;
}

export interface ContractOpts {
  rightStatus?: RightStatus;
  statusReason?: string | null;
  statusSince?: string | null;
  effectiveFrom?: string;
  effectiveTo?: string;
  billingStatus?: CpContract['billingStatus'];
  lastModifiedMs?: number;
  monthlyRateCents?: number;
}

export function createContract(sim: Sim, o: ContractOpts & { account: CpAccount; credential: CpCredential; vehicle: Vehicle }): CpContract {
  const c: CpContract = {
    contractId: sim.ids.next('CON'),
    accountId: o.account.accountId,
    productCode: 'MONTHLY-UNRESERVED',
    credentialIds: [o.credential.credentialId],
    vehicles: [o.vehicle],
    rightStatus: o.rightStatus ?? 'VALID',
    statusReason: o.statusReason ?? null,
    statusSince: o.statusSince ?? null,
    effectiveFrom: o.effectiveFrom ?? '2026-11-01',
    effectiveTo: o.effectiveTo ?? '2026-11-30',
    billingStatus: o.billingStatus ?? 'ACTIVE',
    monthlyRateCents: o.monthlyRateCents ?? 16500,
    lastModifiedAt: stamp(o.lastModifiedMs ?? localToMs('2026-10-28', '09:00:00', sim.world.facility.tz), sim.world.facility.tz),
  };
  cp(sim).contracts.push(c);
  o.credential.contractIds.push(c.contractId);
  return c;
}

/** Create or replace the lane-cache row for a credential. Defaults mirror the contract as of the nightly sync. */
export function setCache(
  sim: Sim,
  o: { credential: CpCredential; contract: CpContract; cachedRightStatus?: RightStatus; cachedEffectiveTo?: string; syncedAtMs?: number },
): LaneCacheRow {
  const rows = cp(sim).laneCache;
  const row: LaneCacheRow = {
    credentialId: o.credential.credentialId,
    contractId: o.contract.contractId,
    cachedRightStatus: o.cachedRightStatus ?? o.contract.rightStatus,
    cachedEffectiveTo: o.cachedEffectiveTo ?? o.contract.effectiveTo,
    syncedAt: stamp(o.syncedAtMs ?? defaultSyncMs(sim), sim.world.facility.tz),
  };
  const i = rows.findIndex((r) => r.credentialId === row.credentialId);
  if (i >= 0) rows[i] = row;
  else rows.push(row);
  return row;
}

export function createMonthly(
  sim: Sim,
  o: ContractOpts & { accountName?: string; accountType?: 'INDIVIDUAL' | 'CORPORATE'; vehicle?: Vehicle } = {},
): { account: CpAccount; credential: CpCredential; contract: CpContract; vehicle: Vehicle } {
  const account = createAccount(sim, { name: o.accountName, type: o.accountType });
  const credential = createCredential(sim);
  const vehicle = o.vehicle ?? newVehicle(sim);
  const contract = createContract(sim, { ...o, account, credential, vehicle });
  setCache(sim, { credential, contract });
  return { account, credential, contract, vehicle };
}

export interface LaneDecision {
  granted: boolean;
  reasonCode: string;
  row: LaneCacheRow | null;
}

/** The lane's decision, made only from its local cache and anti-passback state. */
export function evaluateAtLane(sim: Sim, credential: CpCredential, direction: Direction): LaneDecision {
  const row = cp(sim).laneCache.find((r) => r.credentialId === credential.credentialId) ?? null;
  if (!row) return { granted: false, reasonCode: 'UNKNOWN_CREDENTIAL', row };
  if (row.cachedRightStatus !== 'VALID') return { granted: false, reasonCode: `CONTRACT_${row.cachedRightStatus}`, row };
  if (row.cachedEffectiveTo < sim.world.meta.businessDate) return { granted: false, reasonCode: 'CONTRACT_EXPIRED', row };
  if (direction === 'ENTRY' && credential.apbState === 'IN') return { granted: false, reasonCode: 'ANTIPASSBACK_ALREADY_IN', row };
  if (direction === 'EXIT' && credential.apbState === 'OUT') return { granted: false, reasonCode: 'ANTIPASSBACK_ALREADY_OUT', row };
  return { granted: true, reasonCode: 'OK', row };
}

export function credentialById(sim: Sim, id: string): CpCredential | undefined {
  return cp(sim).credentials.find((c) => c.credentialId === id || c.cardUid === id || c.carrierId === id);
}
