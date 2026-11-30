// LPR cameras. Reads can be normal, low-confidence, misread (OCR confusion) or no-read.

import type { Sim } from '../core/sim.ts';
import type { Lane, LprCandidate, LprRead, Vehicle } from '../core/types.ts';
import { stamp } from '../core/clock.ts';
import { emit } from '../core/eventlog.ts';

const OCR_TWINS: Record<string, string> = {
  '0': 'O', '1': 'I', '8': 'B', '5': 'S', '2': 'Z', '6': 'G',
  B: '8', S: '5', Z: '2', G: '6', D: '0',
};

/** One-character OCR confusion (e.g. 0->O, 8->B). */
export function ocrConfuse(sim: Sim, plate: string): string {
  const idx = [...plate].map((c, i) => (OCR_TWINS[c] ? i : -1)).filter((i) => i >= 0);
  const i = idx.length ? sim.rng.pick(idx) : plate.length - 1;
  const c = plate[i];
  const r = OCR_TWINS[c] ?? (c === '9' ? '8' : '9');
  return plate.slice(0, i) + r + plate.slice(i + 1);
}

export function ocrNormalize(p: string): string {
  return p
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/B/g, '8')
    .replace(/S/g, '5')
    .replace(/Z/g, '2')
    .replace(/G/g, '6')
    .replace(/D/g, '0');
}

/** Same after OCR normalisation, or at most one character different. */
export function platesSimilar(a: string, b: string): boolean {
  const x = ocrNormalize(a);
  const y = ocrNormalize(b);
  if (x === y) return true;
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) d++;
  return d <= 1;
}

export type ReadQuality = 'NORMAL' | 'LOW_CONFIDENCE' | 'MISREAD' | 'NO_READ';

export interface ReadOverride {
  plate: string | null;
  confidence: number;
  candidates: LprCandidate[];
  caption?: string;
}

export function recordRead(
  sim: Sim,
  o: {
    lane: Lane;
    atMs: number;
    vehicle: Vehicle;
    quality?: ReadQuality;
    linkedSessionId?: string | null;
    override?: ReadOverride;
  },
): LprRead {
  const v = o.vehicle;
  const quality = o.quality ?? 'NORMAL';
  const body = `${v.color} ${v.make} ${v.bodyType}`;
  let plate: string | null;
  let confidence: number;
  let candidates: LprCandidate[];
  let caption: string;

  if (o.override) {
    plate = o.override.plate;
    confidence = o.override.confidence;
    candidates = o.override.candidates;
    caption = o.override.caption ?? `Rear of ${body}; plate partially shadowed, characters uncertain.`;
  } else if (quality === 'NORMAL') {
    plate = v.plate;
    confidence = sim.rng.float(0.9, 0.99);
    candidates = [{ plate, confidence }];
    caption = `Rear of ${body}; ${v.state} plate clearly visible, reads ${v.plate} on visual inspection.`;
  } else if (quality === 'LOW_CONFIDENCE') {
    plate = v.plate;
    confidence = sim.rng.float(0.38, 0.58);
    candidates = [
      { plate, confidence },
      { plate: ocrConfuse(sim, v.plate), confidence: Math.max(0.1, Math.round((confidence - 0.06) * 100) / 100) },
    ];
    caption = `Rear of ${body}; plate partially shadowed, characters uncertain.`;
  } else if (quality === 'MISREAD') {
    plate = ocrConfuse(sim, v.plate);
    confidence = sim.rng.float(0.74, 0.86);
    candidates = [
      { plate, confidence },
      { plate: v.plate, confidence: Math.round((confidence - 0.2) * 100) / 100 },
    ];
    caption = `Rear of ${body}; ${v.state} plate visible with slight motion blur, reads ${v.plate} on visual inspection.`;
  } else {
    plate = null;
    confidence = 0;
    candidates = [];
    caption = `Rear of ${v.color} ${v.bodyType}; plate obscured by glare, not legible.`;
  }

  const readId = sim.ids.next('LPR');
  const read: LprRead = {
    readId,
    cameraId: o.lane.lprCameraId,
    laneId: o.lane.laneId,
    direction: o.lane.direction,
    at: stamp(o.atMs, sim.world.facility.tz),
    plate,
    plateState: plate ? v.state : null,
    confidence,
    candidates,
    readQuality: plate === null ? 'NO_READ' : confidence < 0.7 ? 'LOW_CONFIDENCE' : 'NORMAL',
    vehicleDescriptor: `${v.color} ${v.bodyType}`,
    imageRef: `sim-img://${o.lane.lprCameraId}/${readId}.jpg`,
    imageCaption: caption,
    linkedSessionId: o.linkedSessionId ?? null,
  };
  sim.world.lprReads.push(read);
  emit(sim, {
    type: 'LPR_READ',
    source: 'SIM-LPR',
    atMs: o.atMs,
    laneId: o.lane.laneId,
    refs: { readId, sessionId: read.linkedSessionId },
    data: { plate, confidence, readQuality: read.readQuality, vehicleDescriptor: read.vehicleDescriptor },
  });
  return read;
}
