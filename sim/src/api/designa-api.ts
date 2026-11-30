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

export interface DesignaApi {
  now(): Stamp;
  // reads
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
