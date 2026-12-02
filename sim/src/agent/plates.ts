// Chat trigger: before the caller says anything, look at the latest LPR reads on the station's lane
// and ask them to confirm which plate is theirs.

import type { SimDesignaApi } from '../api/designa-api.ts';
import { SEC } from '../core/clock.ts';

export interface PlateOption {
  plate: string | null; // null = a vehicle was seen but its plate could not be read
  readId: string;
  at: string; // HH:MM:SS
  confidence: number;
  vehicle: string; // e.g. "black minivan"
  sessionId: string | null;
}

/** What the caller told us about their plate. */
export interface PlateConfirmation {
  status: 'CONFIRMED' | 'TYPED' | 'UNSURE' | 'NOT_ASKED';
  plate: string | null;
  options: PlateOption[];
}

const WINDOW_SEC = 5 * 60;

/**
 * Vehicles at the lane now: LPR reads on the lane since the last vehicle passage there (cars that drove
 * off are not candidates), within 5 minutes, newest first. A low-confidence read adds its OCR candidates.
 */
export function plateOptions(api: SimDesignaApi, laneId: string): PlateOption[] {
  const now = api.now().ms;
  const from = now - WINDOW_SEC * SEC;
  const lastPass = Math.max(
    from,
    ...api.getLaneEvents({ laneId, fromMs: from, type: 'VEHICLE_PASSAGE' }).data.filter((e) => !e.refs.actionId).map((e) => e.occurredAt.ms),
  );
  const reads = api.getLprReads({ laneId, fromMs: lastPass + 1 }).data.sort((a, b) => b.at.ms - a.at.ms);
  const out: PlateOption[] = [];
  const seen = new Set<string>();
  for (const r of reads) {
    const base = { readId: r.readId, at: r.at.local.slice(11, 19), vehicle: r.vehicleDescriptor, sessionId: r.linkedSessionId };
    if (!r.plate) {
      out.push({ ...base, plate: null, confidence: 0 });
      continue;
    }
    const plates = r.readQuality === 'LOW_CONFIDENCE' ? r.candidates.map((c) => [c.plate, c.confidence] as const) : [[r.plate, r.confidence] as const];
    for (const [plate, confidence] of plates) {
      if (seen.has(plate)) continue;
      seen.add(plate);
      out.push({ ...base, plate, confidence });
    }
  }
  return out.slice(0, 4);
}

export function normalizePlate(p: string): string {
  return p.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Builds the confirmation from what the caller picked or typed (null = not sure). */
export function confirmPlate(options: PlateOption[], answer: string | null): PlateConfirmation {
  if (!answer || !normalizePlate(answer)) return { status: 'UNSURE', plate: null, options };
  const plate = normalizePlate(answer);
  return { status: options.some((o) => o.plate === plate) ? 'CONFIRMED' : 'TYPED', plate, options };
}

/** One compact line for the agent's context. */
export function plateLine(c: PlateConfirmation): string {
  const fmt = (o: PlateOption) => `${o.plate ?? 'NO_READ'} ${o.readId} ${o.at} c${o.confidence.toFixed(2)} ${o.vehicle}${o.sessionId ? ` sess=${o.sessionId}` : ''}`;
  const reads = c.options.length ? c.options.map(fmt).join('; ') : 'none since the last car left';
  if (c.status === 'CONFIRMED') {
    const o = c.options.find((x) => x.plate === c.plate)!;
    return `Caller CONFIRMED their plate: ${fmt(o)}. Do not ask for the plate again. Other reads at lane: ${c.options.filter((x) => x !== o).map(fmt).join('; ') || 'none'}`;
  }
  if (c.status === 'TYPED') return `Caller typed plate ${c.plate}; it is NOT among the lane's recent reads (${reads}). Verify before relying on it.`;
  if (c.status === 'UNSURE') return `Caller could NOT confirm a plate. Recent lane reads: ${reads}. Do not pick a vehicle for them without other evidence.`;
  return `Plate not confirmed by the caller. Recent lane reads: ${reads}.`;
}
