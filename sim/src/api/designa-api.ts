// The interface the AI tool layer will call. SimDesignaApi implements it over the simulated world;
// a real DESIGNA/DDS/Contract Parker adapter would implement the same interface later.
//
// Reads are "as of" the simulated clock: anything that happened (or was ingested) after `now` is invisible.
// Every read returns provenance: source system, source record ids and as-of time (AC03).
// Every command takes an actionId and is idempotent: replaying an actionId returns the original result.

import type { Sim } from '../core/sim.ts';
import type {
  Call, CpAccount, CpContract, CpCredential, Device, LaneCacheRow, LprRead, ParkingSession, SimEvent, StaffMember, Tariff,
} from '../core/types.ts';
import type { Stamp } from '../core/clock.ts';
import { SEC, stamp } from '../core/clock.ts';
import { emit } from '../core/eventlog.ts';
import { publicView } from '../core/view.ts';
import { laneById } from '../systems/facility.ts';
import { platesSimilar } from '../systems/lpr.ts';
import { computeFee, TARIFF } from '../systems/tariff.ts';
import { cardAttempt, postPayment, processorView } from '../systems/payments.ts';
import type { CardOutcome } from '../systems/payments.ts';
import { openBarrier } from '../systems/gate.ts';
import { closeSession } from '../systems/sessions.ts';
import { credentialById, setCache } from '../systems/contracts.ts';
import { onShift, page } from '../systems/staff.ts';

export interface ReadResult<T> {
  data: T;
  source: string;
  sourceIds: string[];
  asOf: Stamp;
  simulated: true;
  notes?: string[];
}

export interface CommandResult {
  actionId: string;
  kind: string;
  accepted: boolean;
  duplicate: boolean;
  status: string;
  detail: Record<string, unknown>;
}

export interface SessionQuery {
  sessionId?: string;
  cardUid?: string;
  carrierIdSuffix?: string;
  plate?: string;
  plateFuzzy?: string;
  status?: string;
  laneId?: string;
  enteredFromMs?: number;
  enteredToMs?: number;
}

export interface LprQuery {
  laneId?: string;
  plate?: string;
  plateFuzzy?: string;
  sessionId?: string;
  fromMs?: number;
  toMs?: number;
  minConfidence?: number;
}

export type ProcessorStatus = ReturnType<typeof processorView>;

export interface ContractRight {
  credential: CpCredential;
  contracts: CpContract[];
  accounts: CpAccount[];
  laneCache: LaneCacheRow | null;
}

/** How a record was tied to the customer. LOOKALIKE = plate differs by one OCR look-alike character: a lead, not identity. */
export type MatchedBy = 'PLATE_EXACT' | 'PLATE_LOOKALIKE' | 'CARD_UID' | 'CARRIER_SUFFIX' | 'CREDENTIAL' | 'SESSION' | 'NEAR_ENTRY';

export interface CustomerRecordsQuery {
  plate?: string;
  cardUid?: string;
  carrierIdSuffix?: string;
  credentialId?: string;
}

export interface CustomerRecords {
  query: CustomerRecordsQuery;
  sessions: (ParkingSession & { matchedBy: MatchedBy })[];
  lprReads: (LprRead & { matchedBy: MatchedBy })[];
  payments: ProcessorStatus[];
  monthlyRights: (ContractRight & { matchedBy: MatchedBy })[];
  /** Factual flags a person (or the gate) must weigh before anything is done. Never a decision. */
  signals: string[];
}

export interface DesignaApi {
  now(): Stamp;
  // reads
  findCustomerRecords(q: CustomerRecordsQuery): ReadResult<CustomerRecords>;
  findSessions(q: SessionQuery): ReadResult<ParkingSession[]>;
  getLprReads(q: LprQuery): ReadResult<LprRead[]>;
  getPaymentStatus(processorRef: string): ReadResult<ProcessorStatus | null>;
  findPayments(q: { sessionId?: string; laneId?: string; fromMs?: number; toMs?: number }): ReadResult<ProcessorStatus[]>;
  getContractRight(q: { credentialId?: string; plate?: string }): ReadResult<ContractRight[]>;
  getDeviceState(laneId: string): ReadResult<Device[]>;
  getLaneEvents(q: { laneId?: string; fromMs?: number; toMs?: number; type?: string }): ReadResult<SimEvent[]>;
  getCall(callId: string): ReadResult<Call | null>;
  getTariff(): ReadResult<Tariff>;
  quoteFee(sessionId: string): ReadResult<{ sessionId: string; entryAt: Stamp; quotedAt: Stamp; feeCents: number; paidCents: number; dueCents: number; tariffVersion: string }>;
  getStaff(): ReadResult<(StaffMember & { onShiftNow: boolean })[]>;
  getPage(pageId: string): ReadResult<{ pageId: string; staffId: string; caseRef: string; sentAt: Stamp; deliveredAt: Stamp | null; acknowledgedAt: Stamp | null } | null>;
  // commands
  commandBarrierOpen(c: { actionId: string; laneId: string; requestedBy: string; approvedBy?: string | null; reason: string }): CommandResult;
  requestPayment(c: { actionId: string; laneId: string; sessionId: string; amountCents: number; simulateOutcome?: CardOutcome }): CommandResult;
  linkPaymentToSession(c: { actionId: string; processorRef: string; sessionId: string; approvedBy: string }): CommandResult;
  closeSession(c: { actionId: string; sessionId: string; laneId: string; passageId: string; approvedBy?: string | null }): CommandResult;
  pageStaff(c: { actionId: string; staffId: string; caseRef: string; message: string }): CommandResult;
  resetAntiPassback(c: { actionId: string; credentialId: string; approvedBy: string; reason: string }): CommandResult;
  requestLaneCacheResync(c: { actionId: string; credentialId: string }): CommandResult;
}

export class SimDesignaApi implements DesignaApi {
  sim: Sim;

  constructor(sim: Sim) {
    this.sim = sim;
  }

  get w() {
    return this.sim.world;
  }

  now(): Stamp {
    return this.w.meta.now;
  }

  get nowMs(): number {
    return this.w.meta.now.ms;
  }

  setNow(ms: number): void {
    this.w.meta.now = stamp(ms, this.w.facility.tz);
  }

  advance(ms: number): void {
    this.setNow(this.nowMs + ms);
  }

  private result<T>(data: T, source: string, sourceIds: string[], notes?: string[]): ReadResult<T> {
    return { data: publicView(data), source, sourceIds, asOf: this.now(), simulated: true, ...(notes?.length ? { notes } : {}) };
  }

  /** A session as PARCS would have shown it at `now` (later payments/closure hidden). */
  private sessionAsOf(s: ParkingSession): ParkingSession {
    const n = this.nowMs;
    if (!s.exitAt || s.exitAt.ms <= n) {
      const paidLater = this.w.payments.filter((p) => p.parcs.sessionId === s.sessionId && p.parcs.postedAt && p.parcs.postedAt.ms > n);
      if (!paidLater.length) return s;
    }
    const posted = this.w.payments.filter((p) => p.parcs.sessionId === s.sessionId && p.parcs.postedAt && p.parcs.postedAt.ms <= n);
    const paidCents = posted.reduce((a, p) => a + p.amountCents, 0);
    const closedNow = s.exitAt !== null && s.exitAt.ms <= n;
    return {
      ...s,
      exitAt: closedNow ? s.exitAt : null,
      exitLaneId: closedNow ? s.exitLaneId : null,
      status: closedNow ? s.status : paidCents > 0 && s.feeCents !== null && paidCents >= s.feeCents ? 'PAID' : 'OPEN',
      paidCents,
      paymentRefs: posted.map((p) => p.processorRef),
      history: s.history.filter((h) => h.at.ms <= n),
    };
  }

  // ------------------------------------------------------------------ reads

  /**
   * Everything tied to one customer identifier, across Abacus sessions, LPR, the processor and Contract Parker.
   * Read-only. Each record says how it matched; `signals` lists facts that must be weighed before acting
   * (ambiguous identity, look-alike-only plates, unposted or unknown payments, stale lane cache...).
   */
  findCustomerRecords(q: CustomerRecordsQuery): ReadResult<CustomerRecords> {
    const n = this.nowMs;
    const plate = q.plate?.toUpperCase().replace(/\s+/g, '') || undefined;
    const cardUid = q.cardUid?.trim() || undefined;
    const suffix = q.carrierIdSuffix?.trim() || undefined;
    const credentialId = q.credentialId?.trim() || undefined;
    if (!plate && !cardUid && !suffix && !credentialId) throw new Error('give at least one of plate, cardUid, carrierIdSuffix, credentialId');

    // Strongest first: a match on the media or credential itself beats a plate, which beats a look-alike plate.
    const RANK: MatchedBy[] = ['CREDENTIAL', 'CARD_UID', 'CARRIER_SUFFIX', 'PLATE_EXACT', 'SESSION', 'NEAR_ENTRY', 'PLATE_LOOKALIKE'];
    const best = (a: MatchedBy | null, b: MatchedBy | null) => (!a ? b : !b ? a : RANK.indexOf(a) <= RANK.indexOf(b) ? a : b);
    const byPlate = (p: string | null): MatchedBy | null =>
      !plate || !p ? null : p === plate ? 'PLATE_EXACT' : platesSimilar(p, plate) ? 'PLATE_LOOKALIKE' : null;

    // Monthly credentials named directly (credential id, card UID or printed number).
    const cp = this.w.contractParker;
    const creds = new Map<string, MatchedBy>();
    const addCred = (id: string, m: MatchedBy | null) => m && creds.set(id, best(creds.get(id) ?? null, m)!);
    for (const c of cp.credentials) {
      if (credentialId && c.credentialId === credentialId) addCred(c.credentialId, 'CREDENTIAL');
      if (cardUid && c.cardUid === cardUid) addCred(c.credentialId, 'CARD_UID');
      if (suffix && c.carrierId.endsWith(suffix)) addCred(c.credentialId, 'CARRIER_SUFFIX');
    }
    for (const k of cp.contracts) for (const id of k.credentialIds) addCred(id, k.vehicles.reduce<MatchedBy | null>((m, v) => best(m, byPlate(v.plate)), null));

    // Sessions a clear read of this exact plate is linked to (a ticket session whose own plate is missing or wrong).
    const viaRead = new Set(this.w.lprReads.filter((r) => r.at.ms <= n && r.linkedSessionId && byPlate(r.plate) === 'PLATE_EXACT').map((r) => r.linkedSessionId!));

    // Parking sessions, as PARCS shows them now.
    const sessions = this.w.sessions
      .filter((s) => s.entryAt.ms <= n)
      .map((s) => this.sessionAsOf(s))
      .map((s) => {
        let m: MatchedBy | null = byPlate(s.plate);
        if (cardUid && s.cardUid === cardUid) m = best(m, 'CARD_UID');
        if (suffix && s.carrierId.endsWith(suffix)) m = best(m, 'CARRIER_SUFFIX');
        if (s.credentialId && creds.has(s.credentialId)) m = best(m, creds.get(s.credentialId) === 'PLATE_LOOKALIKE' ? 'PLATE_LOOKALIKE' : 'CREDENTIAL');
        if (viaRead.has(s.sessionId)) m = best(m, 'SESSION');
        return { ...s, matchedBy: m };
      })
      .filter((s): s is ParkingSession & { matchedBy: MatchedBy } => s.matchedBy !== null)
      .sort((a, b) => b.entryAt.ms - a.entryAt.ms)
      .slice(0, 10);
    for (const s of sessions) if (s.credentialId) addCred(s.credentialId, s.matchedBy === 'PLATE_LOOKALIKE' ? 'PLATE_LOOKALIKE' : 'SESSION');
    const sessionMatch = new Map(sessions.map((s) => [s.sessionId, s.matchedBy]));

    // Plate reads: the plate itself, a look-alike or OCR candidate, a read linked to a matched session, or an
    // unlinked read at the entry lane within 10 s of a matched session that has no entry read.
    const noEntryRead = sessions.filter((s) => !s.lprEntryReadId && s.matchedBy !== 'PLATE_LOOKALIKE');
    const unlinkedNear = (r: LprRead) => noEntryRead.find((s) => r.laneId === s.entryLaneId && Math.abs(r.at.ms - s.entryAt.ms) <= 10 * SEC);
    const lprReads = this.w.lprReads
      .filter((r) => r.at.ms <= n)
      .map((r) => {
        let m = byPlate(r.plate);
        for (const c of r.candidates) if (c.plate !== r.plate && byPlate(c.plate)) m = best(m, 'PLATE_LOOKALIKE');
        if (r.linkedSessionId && sessionMatch.has(r.linkedSessionId)) m = best(m, sessionMatch.get(r.linkedSessionId) === 'PLATE_LOOKALIKE' ? 'PLATE_LOOKALIKE' : 'SESSION');
        if (!m && !r.linkedSessionId && unlinkedNear(r)) m = 'NEAR_ENTRY';
        return { ...r, matchedBy: m };
      })
      .filter((r): r is LprRead & { matchedBy: MatchedBy } => r.matchedBy !== null)
      .sort((a, b) => b.at.ms - a.at.ms)
      .slice(0, 8);

    // Card payments sent to or posted on a matched session.
    const payments = this.w.payments
      .filter((p) => p.attemptAt.ms <= n && (sessionMatch.has(p.sessionIdSent) || (p.parcs.sessionId !== null && sessionMatch.has(p.parcs.sessionId))))
      .map((p) => processorView(p, n));

    const monthlyRights = [...creds].flatMap(([id, matchedBy]) => {
      const credential = credentialById(this.sim, id);
      if (!credential) return [];
      const contracts = cp.contracts.filter((c) => credential.contractIds.includes(c.contractId));
      return [{
        matchedBy,
        credential,
        contracts,
        accounts: cp.accounts.filter((a) => contracts.some((c) => c.accountId === a.accountId)),
        laneCache: cp.laneCache.find((r) => r.credentialId === id) ?? null,
      }];
    });

    // ---- signals: facts only, worded so they cannot be read as permission
    const signals: string[] = [];
    const active = sessions.filter((s) => s.status !== 'CLOSED');
    const strong = active.filter((s) => s.matchedBy !== 'PLATE_LOOKALIKE');
    const weak = active.filter((s) => s.matchedBy === 'PLATE_LOOKALIKE');
    const ids = (xs: { sessionId: string }[]) => xs.map((s) => s.sessionId).join(',');
    if (!sessions.length && !lprReads.length && !monthlyRights.length) signals.push('NO_RECORDS: nothing is tied to this identifier as of now.');
    if (strong.length > 1) signals.push(`AMBIGUOUS: ${strong.length} active sessions match (${ids(strong)}); identity is not settled, do not pick one.`);
    if (!strong.length && weak.length) signals.push(`LOOKALIKE_ONLY: only look-alike plates match (${ids(weak)}); not proof it is this vehicle.`);
    if (strong.length === 1 && weak.length) signals.push(`LOOKALIKE_ALSO: other active sessions have look-alike plates (${ids(weak)}); confirm the vehicle before acting.`);
    for (const s of active) if (s.status === 'PAID') signals.push(`SESSION_PAID: ${s.sessionId} is PAID in PARCS.`);
    // A clear exit read linked to a session (its ticket was presented) whose plate differs from the session's: misread or swap.
    // Found whichever identifier was searched (plate or the ticket's card).
    const exitLanes = new Set(this.w.facility.lanes.filter((l) => l.direction === 'EXIT').map((l) => l.laneId));
    for (const s of active.filter((x) => x.plate)) {
      const presented = this.w.lprReads
        .filter((r) => r.at.ms <= n && r.linkedSessionId === s.sessionId && exitLanes.has(r.laneId) && r.plate && r.plate !== s.plate && r.readQuality === 'NORMAL')
        .sort((a, b) => b.at.ms - a.at.ms)[0];
      if (!presented) continue;
      const entry = this.w.lprReads.find((r) => r.readId === s.lprEntryReadId);
      const lookalike = platesSimilar(s.plate!, presented.plate!);
      signals.push(
        `TICKET_PLATE_DIFFERS: ${s.sessionId} was entered as ${s.plate}${entry ? ` (${entry.readId} c${entry.confidence.toFixed(2)}, ${entry.vehicleDescriptor})` : ''}, ` +
          `but the vehicle presenting its ticket reads ${presented.plate} (${presented.readId} c${presented.confidence.toFixed(2)}, ${presented.vehicleDescriptor}): ` +
          (lookalike
            ? 'one OCR look-alike character apart. If descriptors match, the images agree and no other OPEN session has this plate, that is a bad read (BAD_READ), not a swap.'
            : 'a different plate: possible ticket swap.'),
      );
    }
    for (const r of lprReads.filter((x) => x.matchedBy === 'NEAR_ENTRY')) {
      const s = unlinkedNear(r)!;
      const dt = Math.round((s.entryAt.ms - r.at.ms) / SEC);
      signals.push(`UNLINKED_ENTRY_READ: ${s.sessionId} has no entry read; ${r.readId} (${r.plate ?? 'NO_READ'} c${r.confidence.toFixed(2)}, ${r.vehicleDescriptor}) was taken at its entry lane ${Math.abs(dt)} s ${dt >= 0 ? 'before' : 'after'} the session started and is linked to nothing.`);
    }
    for (const p of payments) {
      const $ = `$${(p.amountCents / 100).toFixed(2)}`;
      if (p.status === 'PENDING') signals.push(`PAYMENT_UNKNOWN: ${p.processorRef} ${$} has no final result yet; never charge again.`);
      else if (p.status === 'DECLINED') signals.push(`PAYMENT_DECLINED: ${p.processorRef} ${$}.`);
      else if (!p.parcsPosted) signals.push(`CAPTURED_NOT_POSTED: ${p.processorRef} ${$} captured at the processor but not posted to PARCS (sent for ${p.sessionIdSent}).`);
      if (p.duplicateSuspected) signals.push(`DUPLICATE_SUSPECTED: ${p.processorRef}.`);
    }
    for (const r of monthlyRights) {
      const c = r.credential;
      if (r.contracts.length > 1) signals.push(`CONFLICTING_CONTRACTS: ${c.credentialId} is on ${r.contracts.length} contracts (${r.contracts.map((k) => `${k.contractId} ${k.rightStatus}`).join(', ')}).`);
      for (const k of r.contracts) if (k.rightStatus !== 'VALID') signals.push(`RIGHT_NOT_VALID: ${k.contractId} is ${k.rightStatus}${k.statusReason ? ` (${k.statusReason})` : ''}.`);
      const cache = r.laneCache;
      const src = cache && r.contracts.find((k) => k.contractId === cache.contractId);
      if (cache && (!src || src.rightStatus !== cache.cachedRightStatus || src.effectiveTo !== cache.cachedEffectiveTo)) {
        signals.push(
          `LANE_CACHE_DIFFERS: ${c.credentialId} lane cache says ${cache.contractId} ${cache.cachedRightStatus} to ${cache.cachedEffectiveTo} (synced ${cache.syncedAt.local.slice(0, 10)}); ` +
            `Contract Parker says ${src ? `${src.rightStatus} to ${src.effectiveTo}` : 'that contract is not on the credential'}.`,
        );
      }
      if (c.apbState !== 'NEUTRAL') signals.push(`ANTI_PASSBACK: ${c.credentialId} is ${c.apbState}${c.apbUpdatedAt ? ` since ${c.apbUpdatedAt.local.slice(11, 19)}` : ''}.`);
    }

    const query = Object.fromEntries(Object.entries({ plate, cardUid, carrierIdSuffix: suffix, credentialId }).filter(([, v]) => v)) as CustomerRecordsQuery;
    return this.result(
      { query, sessions, lprReads, payments, monthlyRights, signals },
      'SIM-ABACUS+SIM-LPR+SIM-PAYMENT-PROCESSOR+SIM-CONTRACT-PARKER',
      [...sessions.map((s) => s.sessionId), ...lprReads.map((r) => r.readId), ...payments.map((p) => p.processorRef), ...monthlyRights.map((r) => r.credential.credentialId)],
      ['Read-only search. A record found is evidence to check, not permission: confirm it is this vehicle; every action still goes through the safety gate.'],
    );
  }

  findSessions(q: SessionQuery): ReadResult<ParkingSession[]> {
    const n = this.nowMs;
    const up = (x?: string) => x?.toUpperCase().replace(/\s+/g, '');
    const out = this.w.sessions
      .filter((s) => s.entryAt.ms <= n)
      .map((s) => this.sessionAsOf(s))
      .filter(
        (s) =>
          (!q.sessionId || s.sessionId === q.sessionId) &&
          (!q.cardUid || s.cardUid === q.cardUid) &&
          (!q.carrierIdSuffix || s.carrierId.endsWith(q.carrierIdSuffix)) &&
          (!q.plate || (s.plate !== null && s.plate === up(q.plate))) &&
          (!q.plateFuzzy || (s.plate !== null && platesSimilar(s.plate, q.plateFuzzy))) &&
          (!q.status || s.status === q.status.toUpperCase()) &&
          (!q.laneId || s.entryLaneId === q.laneId || s.exitLaneId === q.laneId) &&
          (q.enteredFromMs === undefined || s.entryAt.ms >= q.enteredFromMs) &&
          (q.enteredToMs === undefined || s.entryAt.ms <= q.enteredToMs),
      );
    return this.result(out, 'SIM-ABACUS', out.map((s) => s.sessionId));
  }

  getLprReads(q: LprQuery): ReadResult<LprRead[]> {
    const n = this.nowMs;
    const out = this.w.lprReads.filter(
      (r) =>
        r.at.ms <= n &&
        (!q.laneId || r.laneId === q.laneId) &&
        (!q.plate || r.plate === q.plate.toUpperCase().replace(/\s+/g, '')) &&
        (!q.plateFuzzy || [r.plate, ...r.candidates.map((c) => c.plate)].some((p) => p !== null && platesSimilar(p, q.plateFuzzy!))) &&
        (!q.sessionId || r.linkedSessionId === q.sessionId) &&
        (q.fromMs === undefined || r.at.ms >= q.fromMs) &&
        (q.toMs === undefined || r.at.ms <= q.toMs) &&
        (q.minConfidence === undefined || r.confidence >= q.minConfidence),
    );
    return this.result(out, 'SIM-LPR', out.map((r) => r.readId));
  }

  getPaymentStatus(processorRef: string): ReadResult<ProcessorStatus | null> {
    const p = this.w.payments.find((x) => x.processorRef === processorRef && x.attemptAt.ms <= this.nowMs);
    return this.result(p ? processorView(p, this.nowMs) : null, 'SIM-PAYMENT-PROCESSOR', p ? [p.processorRef] : [], p ? [] : ['No processor record for that reference as of now.']);
  }

  findPayments(q: { sessionId?: string; laneId?: string; fromMs?: number; toMs?: number }): ReadResult<ProcessorStatus[]> {
    const n = this.nowMs;
    const out = this.w.payments
      .filter(
        (p) =>
          p.attemptAt.ms <= n &&
          (!q.sessionId || p.sessionIdSent === q.sessionId || p.parcs.sessionId === q.sessionId) &&
          (!q.laneId || p.laneId === q.laneId) &&
          (q.fromMs === undefined || p.attemptAt.ms >= q.fromMs) &&
          (q.toMs === undefined || p.attemptAt.ms <= q.toMs),
      )
      .map((p) => processorView(p, n));
    return this.result(out, 'SIM-PAYMENT-PROCESSOR', out.map((p) => p.processorRef));
  }

  getContractRight(q: { credentialId?: string; plate?: string }): ReadResult<ContractRight[]> {
    const cp = this.w.contractParker;
    let creds: CpCredential[] = [];
    if (q.credentialId) {
      const c = credentialById(this.sim, q.credentialId);
      if (c) creds = [c];
    } else if (q.plate) {
      const plate = q.plate.toUpperCase().replace(/\s+/g, '');
      const ids = new Set(cp.contracts.filter((c) => c.vehicles.some((v) => v.plate === plate)).flatMap((c) => c.credentialIds));
      creds = cp.credentials.filter((c) => ids.has(c.credentialId));
    }
    const out = creds.map((credential) => {
      const contracts = cp.contracts.filter((c) => credential.contractIds.includes(c.contractId));
      return {
        credential,
        contracts,
        accounts: cp.accounts.filter((a) => contracts.some((c) => c.accountId === a.accountId)),
        laneCache: cp.laneCache.find((r) => r.credentialId === credential.credentialId) ?? null,
      };
    });
    return this.result(out, 'SIM-CONTRACT-PARKER', out.flatMap((r) => [r.credential.credentialId, ...r.contracts.map((c) => c.contractId)]), [
      'contracts = Contract Parker (authoritative). laneCache = the copy the lane controllers decide from.',
    ]);
  }

  getDeviceState(laneId: string): ReadResult<Device[]> {
    const out = this.w.devices.filter((d) => d.laneId === laneId);
    return this.result(out, 'SIM-LANE-CONTROLLER', out.map((d) => d.deviceId));
  }

  getLaneEvents(q: { laneId?: string; fromMs?: number; toMs?: number; type?: string }): ReadResult<SimEvent[]> {
    const n = this.nowMs;
    const out = this.w.events.filter(
      (e) =>
        e.ingestedAt.ms <= n &&
        (!q.laneId || e.laneId === q.laneId) &&
        (!q.type || e.type === q.type) &&
        (q.fromMs === undefined || e.occurredAt.ms >= q.fromMs) &&
        (q.toMs === undefined || e.occurredAt.ms <= q.toMs),
    );
    return this.result(out, 'SIM-EVENT-LOG', out.map((e) => e.eventId), ['Only events ingested by now are visible; late events appear when ingested.']);
  }

  getCall(callId: string): ReadResult<Call | null> {
    const c = this.w.calls.find((x) => x.callId === callId && x.startedAt.ms <= this.nowMs) ?? null;
    if (!c) return this.result(null, 'SIM-INTERCOM', []);
    const elapsed = (this.nowMs - c.startedAt.ms) / SEC;
    const view = { ...c, transcript: c.transcript.filter((l) => l.offsetSec <= elapsed), endedAt: c.endedAt.ms <= this.nowMs ? c.endedAt : null };
    return this.result(view as Call, 'SIM-INTERCOM', [c.callId]);
  }

  getTariff(): ReadResult<Tariff> {
    return this.result(TARIFF, 'SIM-ABACUS', [TARIFF.tariffVersion]);
  }

  quoteFee(sessionId: string) {
    const s = this.w.sessions.find((x) => x.sessionId === sessionId);
    if (!s) throw new Error(`Unknown session ${sessionId}`);
    const v = this.sessionAsOf(s);
    const feeCents = computeFee(s.entryAt.ms, this.nowMs);
    return this.result(
      { sessionId, entryAt: s.entryAt, quotedAt: this.now(), feeCents, paidCents: v.paidCents, dueCents: Math.max(0, feeCents - v.paidCents), tariffVersion: TARIFF.tariffVersion },
      'SIM-ABACUS',
      [sessionId, TARIFF.tariffVersion],
    );
  }

  getStaff() {
    const out = this.w.staff.map((s) => ({ ...s, onShiftNow: onShift(this.sim, s, this.nowMs) }));
    return this.result(out, 'SIM-PHQ', out.map((s) => s.staffId));
  }

  getPage(pageId: string) {
    const p = this.w.pages.find((x) => x.pageId === pageId);
    if (!p) return this.result(null, 'SIM-PHQ', []);
    const n = this.nowMs;
    return this.result(
      {
        pageId: p.pageId,
        staffId: p.staffId,
        caseRef: p.caseRef,
        sentAt: p.sentAt,
        deliveredAt: p.deliveredAt.ms <= n ? p.deliveredAt : null,
        acknowledgedAt: p._simAckAtMs !== null && p._simAckAtMs <= n ? stamp(p._simAckAtMs, this.w.facility.tz) : null,
      },
      'SIM-PHQ',
      [p.pageId],
    );
  }

  // ------------------------------------------------------------------ commands

  private once(actionId: string, kind: string, request: Record<string, unknown>, run: () => Omit<CommandResult, 'actionId' | 'kind' | 'duplicate'>): CommandResult {
    if (!actionId) throw new Error('actionId is required for every command');
    const prior = this.w.actions.find((a) => a.actionId === actionId);
    if (prior) return { ...(prior.result as unknown as CommandResult), duplicate: true };
    const r = run();
    const result: CommandResult = { actionId, kind, duplicate: false, ...r };
    this.w.actions.push({ actionId, kind, at: this.now(), request, result: result as unknown as Record<string, unknown> });
    emit(this.sim, {
      type: r.accepted ? 'ACTION_EXECUTED' : 'ACTION_REJECTED',
      source: 'SIM-INTEGRATION',
      atMs: this.nowMs,
      refs: { actionId },
      data: { kind, status: r.status },
    });
    return result;
  }

  private reject(status: string, detail: Record<string, unknown> = {}) {
    return { accepted: false, status, detail };
  }

  commandBarrierOpen(c: { actionId: string; laneId: string; requestedBy: string; approvedBy?: string | null; reason: string }): CommandResult {
    return this.once(c.actionId, 'BARRIER_OPEN', c, () => {
      const lane = laneById(this.w.facility, c.laneId);
      const cmd = openBarrier(this.sim, { lane, atMs: this.nowMs, requestedBy: c.requestedBy, approvedBy: c.approvedBy ?? null, reason: c.reason, actionId: c.actionId });
      this.advance(10 * SEC);
      return {
        accepted: true,
        status: cmd.ack.result === 'ACK' ? (cmd.passageIds.length ? 'ACK_PASSAGE_OBSERVED' : 'ACK_NO_PASSAGE') : 'NACK',
        detail: { commandId: cmd.commandId, ack: cmd.ack, passageIds: cmd.passageIds, note: 'An ACK is not proof of passage; passageIds come from the loop detector.' },
      };
    });
  }

  requestPayment(c: { actionId: string; laneId: string; sessionId: string; amountCents: number; simulateOutcome?: CardOutcome }): CommandResult {
    return this.once(c.actionId, 'REQUEST_PAYMENT', c, () => {
      const lane = laneById(this.w.facility, c.laneId);
      if (!lane.cardReaderId) return this.reject('NO_CARD_READER_ON_LANE');
      const s = this.w.sessions.find((x) => x.sessionId === c.sessionId);
      if (!s) return this.reject('UNKNOWN_SESSION');
      if (!Number.isInteger(c.amountCents) || c.amountCents <= 0) return this.reject('INVALID_AMOUNT');
      const outcome = c.simulateOutcome ?? 'SUCCESS';
      const ps = cardAttempt(this.sim, { lane, sessionId: s.sessionId, amountCents: c.amountCents, atMs: this.nowMs, outcome });
      if (outcome === 'SUCCESS') {
        s.feeCents = computeFee(s.entryAt.ms, this.nowMs);
        postPayment(this.sim, ps[0], s, this.nowMs + 4 * SEC);
      }
      this.advance(outcome === 'TIMEOUT_AFTER_SUCCESS' ? 31 * SEC : outcome === 'DUPLICATE' ? 30 * SEC : 5 * SEC);
      return {
        accepted: true,
        status: `READER_${ps[ps.length - 1].readerResult}`,
        detail: { processorRefs: ps.map((p) => p.processorRef), readerResults: ps.map((p) => p.readerResult), posted: outcome === 'SUCCESS' },
      };
    });
  }

  linkPaymentToSession(c: { actionId: string; processorRef: string; sessionId: string; approvedBy: string }): CommandResult {
    return this.once(c.actionId, 'LINK_PAYMENT_TO_SESSION', c, () => {
      if (!c.approvedBy) return this.reject('APPROVAL_REQUIRED');
      const p = this.w.payments.find((x) => x.processorRef === c.processorRef);
      const s = this.w.sessions.find((x) => x.sessionId === c.sessionId);
      if (!p || !s) return this.reject('UNKNOWN_PAYMENT_OR_SESSION');
      const view = processorView(p, this.nowMs);
      if (view.status !== 'CAPTURED') return this.reject(`PAYMENT_NOT_CAPTURED (${view.status})`);
      if (p.parcs.posted) return this.reject('ALREADY_POSTED', { sessionId: p.parcs.sessionId });
      if (s.feeCents === null) s.feeCents = computeFee(s.entryAt.ms, this.nowMs);
      postPayment(this.sim, p, s, this.nowMs, `LINKED:${c.approvedBy}`);
      return { accepted: true, status: 'POSTED', detail: { sessionId: s.sessionId, sessionStatus: s.status, paidCents: s.paidCents, feeCents: s.feeCents } };
    });
  }

  closeSession(c: { actionId: string; sessionId: string; laneId: string; passageId: string; approvedBy?: string | null }): CommandResult {
    return this.once(c.actionId, 'CLOSE_SESSION', c, () => {
      const s = this.w.sessions.find((x) => x.sessionId === c.sessionId);
      if (!s) return this.reject('UNKNOWN_SESSION');
      if (s.status === 'CLOSED') return this.reject('ALREADY_CLOSED');
      const passage = this.w.gate.passages.find((p) => p.passageId === c.passageId && p.laneId === c.laneId && p.at.ms <= this.nowMs);
      if (!passage) return this.reject('NO_MATCHING_PASSAGE');
      if (s.status !== 'PAID' && !c.approvedBy) return this.reject('UNPAID_REQUIRES_APPROVAL', { paidCents: s.paidCents, feeCents: s.feeCents });
      closeSession(this.sim, s, { laneId: c.laneId, atMs: this.nowMs, by: c.approvedBy ? `APPROVED:${c.approvedBy}` : 'INTEGRATION', passageId: passage.passageId });
      return { accepted: true, status: 'CLOSED', detail: { sessionId: s.sessionId, passageId: passage.passageId } };
    });
  }

  pageStaff(c: { actionId: string; staffId: string; caseRef: string; message: string }): CommandResult {
    return this.once(c.actionId, 'PAGE_STAFF', c, () => {
      if (!this.w.staff.some((s) => s.staffId === c.staffId)) return this.reject('UNKNOWN_STAFF');
      const p = page(this.sim, { staffId: c.staffId, atMs: this.nowMs, caseRef: c.caseRef, actionId: c.actionId, message: c.message });
      return { accepted: true, status: 'SENT', detail: { pageId: p.pageId, note: 'Poll getPage for delivery and acknowledgement; they are separate.' } };
    });
  }

  resetAntiPassback(c: { actionId: string; credentialId: string; approvedBy: string; reason: string }): CommandResult {
    return this.once(c.actionId, 'RESET_ANTIPASSBACK', c, () => {
      if (!c.approvedBy || !c.reason) return this.reject('APPROVAL_AND_REASON_REQUIRED');
      const cred = credentialById(this.sim, c.credentialId);
      if (!cred) return this.reject('UNKNOWN_CREDENTIAL');
      const before = cred.apbState;
      cred.apbState = 'NEUTRAL';
      cred.apbUpdatedAt = this.now();
      emit(this.sim, { type: 'APB_STATE_CHANGED', source: 'SIM-ABACUS', atMs: this.nowMs, refs: { credentialId: cred.credentialId, actionId: c.actionId }, data: { before, apbState: 'NEUTRAL', approvedBy: c.approvedBy, reason: c.reason } });
      return { accepted: true, status: 'RESET', detail: { credentialId: cred.credentialId, before, after: 'NEUTRAL' } };
    });
  }

  requestLaneCacheResync(c: { actionId: string; credentialId: string }): CommandResult {
    return this.once(c.actionId, 'LANE_CACHE_RESYNC', c, () => {
      const cred = credentialById(this.sim, c.credentialId);
      if (!cred) return this.reject('UNKNOWN_CREDENTIAL');
      const contracts = this.w.contractParker.contracts.filter((x) => cred.contractIds.includes(x.contractId));
      if (contracts.length !== 1) return this.reject('AMBIGUOUS_CONTRACTS_REQUIRE_ACCOUNT_TEAM', { contractIds: contracts.map((x) => x.contractId) });
      const row = setCache(this.sim, { credential: cred, contract: contracts[0], syncedAtMs: this.nowMs });
      emit(this.sim, { type: 'CP_LANE_CACHE_SYNC', source: 'SIM-CONTRACT-PARKER', atMs: this.nowMs, refs: { credentialId: cred.credentialId, actionId: c.actionId }, data: { recordsSynced: 1, recordsFailed: 0 } });
      return { accepted: true, status: 'RESYNCED', detail: { row } };
    });
  }
}
