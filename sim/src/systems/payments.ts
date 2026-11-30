// Mock credit card reader (exit lanes) + processor ledger. All records are labelled simulated.
// Controlled outcomes per the plan: success, decline, timeout, duplicate response, delayed status.

import type { Sim } from '../core/sim.ts';
import type { Lane, ParkingSession, Payment, ReaderResult } from '../core/types.ts';
import { SEC, stamp } from '../core/clock.ts';
import { emit } from '../core/eventlog.ts';
import { addHistory } from './sessions.ts';

export type CardOutcome = 'SUCCESS' | 'DECLINE' | 'TIMEOUT_AFTER_SUCCESS' | 'DUPLICATE' | 'DELAYED';
export const CARD_OUTCOMES: CardOutcome[] = ['SUCCESS', 'DECLINE', 'TIMEOUT_AFTER_SUCCESS', 'DUPLICATE', 'DELAYED'];

// Simulation assumption for the configured non-cash POS tender mapping (150-154). 0 = cash.
const BRANDS: [string, number][] = [
  ['VISA', 150],
  ['MASTERCARD', 151],
  ['AMEX', 152],
  ['DISCOVER', 153],
  ['OTHER_CARD', 154],
];

export interface Card {
  brand: string;
  paymentType: number;
  last4: string;
  token: string;
}

export function newCard(sim: Sim): Card {
  const [brand, paymentType] = sim.rng.pick(BRANDS);
  return { brand, paymentType, last4: sim.rng.digits(4), token: 'tok_sim_' + sim.rng.hex(12).toLowerCase() };
}

function makePayment(
  sim: Sim,
  o: {
    lane: Lane;
    sessionId: string;
    amountCents: number;
    atMs: number;
    card: Card;
    readerResult: ReaderResult;
    approved: boolean;
    responseCode: string;
    visibleFromMs?: number;
    duplicateSuspected?: boolean;
  },
): Payment {
  const p: Payment = {
    paymentId: sim.ids.next('PAY'),
    processorRef: 'PRC' + sim.rng.digits(10),
    token: o.card.token,
    cardBrand: o.card.brand,
    cardLast4: o.card.last4,
    paymentType: o.card.paymentType,
    amountCents: o.amountCents,
    currency: 'USD',
    laneId: o.lane.laneId,
    readerId: o.lane.cardReaderId ?? 'NONE',
    sessionIdSent: o.sessionId,
    attemptAt: stamp(o.atMs, sim.world.facility.tz),
    readerResult: o.readerResult,
    processor: {
      authState: o.approved ? 'APPROVED' : 'DECLINED',
      captureState: o.approved ? 'CAPTURED' : 'NOT_CAPTURED',
      responseCode: o.responseCode,
      duplicateSuspected: o.duplicateSuspected ?? false,
    },
    parcs: { posted: false, postedAt: null, sessionId: null },
    receiptId: null,
    label: 'SIMULATED - not a real financial record',
    _simVisibleFromMs: o.visibleFromMs ?? o.atMs,
  };
  sim.world.payments.push(p);
  return p;
}

function readerEvent(sim: Sim, p: Payment, type: string, afterMs: number, readerMessage: string): void {
  emit(sim, {
    type,
    source: 'SIM-PAYMENT',
    atMs: p.attemptAt.ms + afterMs,
    laneId: p.laneId,
    refs: { paymentId: p.paymentId, processorRef: p.processorRef, sessionId: p.sessionIdSent },
    data: { amountCents: p.amountCents, readerResult: p.readerResult, readerMessage, cardBrand: p.cardBrand, cardLast4: p.cardLast4 },
  });
}

/** One customer interaction with the exit card reader. Returns every processor record it created. */
export function cardAttempt(
  sim: Sim,
  o: { lane: Lane; sessionId: string; amountCents: number; atMs: number; outcome: CardOutcome; card?: Card; delayedVisibleAfterMs?: number },
): Payment[] {
  const card = o.card ?? newCard(sim);
  const base = { lane: o.lane, sessionId: o.sessionId, amountCents: o.amountCents, card };
  switch (o.outcome) {
    case 'SUCCESS': {
      const p = makePayment(sim, { ...base, atMs: o.atMs, readerResult: 'SUCCESS', approved: true, responseCode: '00' });
      readerEvent(sim, p, 'PAYMENT_APPROVED', 3 * SEC, 'APPROVED');
      return [p];
    }
    case 'DECLINE': {
      const p = makePayment(sim, { ...base, atMs: o.atMs, readerResult: 'DECLINE', approved: false, responseCode: '05' });
      readerEvent(sim, p, 'PAYMENT_DECLINED', 3 * SEC, 'DECLINED - DO NOT HONOR');
      return [p];
    }
    case 'TIMEOUT_AFTER_SUCCESS': {
      // The processor approved and captured, but the response never reached the lane.
      const p = makePayment(sim, { ...base, atMs: o.atMs, readerResult: 'TIMEOUT', approved: true, responseCode: '00' });
      readerEvent(sim, p, 'PAYMENT_TIMEOUT', 30 * SEC, 'NO RESPONSE FROM HOST - SEE ATTENDANT');
      return [p];
    }
    case 'DUPLICATE': {
      // First tap times out (but was captured); the customer taps again; the second is also captured.
      const p1 = makePayment(sim, { ...base, atMs: o.atMs, readerResult: 'TIMEOUT', approved: true, responseCode: '00' });
      readerEvent(sim, p1, 'PAYMENT_TIMEOUT', 20 * SEC, 'NO RESPONSE FROM HOST - TRY AGAIN');
      const p2 = makePayment(sim, {
        ...base,
        atMs: o.atMs + 25 * SEC,
        readerResult: 'DUPLICATE_RESPONSE',
        approved: true,
        responseCode: '00',
        duplicateSuspected: true,
      });
      readerEvent(sim, p2, 'PAYMENT_ERROR', 3 * SEC, 'DUPLICATE TRANSACTION - SEE ATTENDANT');
      return [p1, p2];
    }
    case 'DELAYED': {
      const p = makePayment(sim, {
        ...base,
        atMs: o.atMs,
        readerResult: 'PENDING',
        approved: true,
        responseCode: '00',
        visibleFromMs: o.atMs + (o.delayedVisibleAfterMs ?? 90 * SEC),
      });
      readerEvent(sim, p, 'PAYMENT_PENDING', 3 * SEC, 'PROCESSING - PLEASE WAIT');
      return [p];
    }
  }
}

/** PARCS posting: links a payment to its session. */
export function postPayment(sim: Sim, p: Payment, s: ParkingSession, atMs: number, by = 'LANE_LOGIC'): void {
  const tz = sim.world.facility.tz;
  p.parcs = { posted: true, postedAt: stamp(atMs, tz), sessionId: s.sessionId };
  p.receiptId = sim.ids.next('RCT');
  s.paidCents += p.amountCents;
  s.paymentRefs.push(p.processorRef);
  if (s.feeCents === null || s.paidCents >= s.feeCents) s.status = 'PAID';
  addHistory(sim, s, atMs, `PAYMENT_POSTED ${p.processorRef} ${p.amountCents}c`, by);
  emit(sim, {
    type: 'PAYMENT_POSTED',
    source: 'SIM-ABACUS',
    atMs,
    laneId: p.laneId,
    refs: { sessionId: s.sessionId, paymentId: p.paymentId, processorRef: p.processorRef, receiptId: p.receiptId },
    data: { amountCents: p.amountCents, paidCents: s.paidCents, feeCents: s.feeCents, postedBy: by },
  });
}

/** What the processor reports for a payment at a given time. */
export function processorView(p: Payment, nowMs: number) {
  const common = {
    processorRef: p.processorRef,
    paymentId: p.paymentId,
    amountCents: p.amountCents,
    currency: p.currency,
    cardBrand: p.cardBrand,
    cardLast4: p.cardLast4,
    paymentType: p.paymentType,
    laneId: p.laneId,
    readerId: p.readerId,
    sessionIdSent: p.sessionIdSent,
    attemptAt: p.attemptAt,
    readerResult: p.readerResult,
    label: p.label,
  };
  if (nowMs < p._simVisibleFromMs) {
    return { ...common, status: 'PENDING' as const, authState: null, captureState: null, responseCode: null, duplicateSuspected: null, parcsPosted: false, parcsSessionId: null, receiptId: null };
  }
  const posted = p.parcs.posted && p.parcs.postedAt !== null && p.parcs.postedAt.ms <= nowMs;
  return {
    ...common,
    status: p.processor.authState === 'DECLINED' ? ('DECLINED' as const) : ('CAPTURED' as const),
    authState: p.processor.authState,
    captureState: p.processor.captureState,
    responseCode: p.processor.responseCode,
    duplicateSuspected: p.processor.duplicateSuspected,
    parcsPosted: posted,
    parcsSessionId: posted ? p.parcs.sessionId : null,
    receiptId: posted ? p.receiptId : null,
  };
}
