// A simple simulated caller for automated runs (proof report). A real driver at the lane wants to get through,
// knows their own car, and has nothing to add beyond what they already said. A caller who never answers is not
// realistic, and neither is one who cannot say whether a plate is theirs.

import type { SimDesignaApi } from '../api/designa-api.ts';
import type { Expected } from '../seed/scenarios/common.ts';

export interface SimCaller {
  /** The caller's real plate (from the answer key), or null if not known. */
  plate: string | null;
  /** The caller already said they do not know their plate (e.g. a rental). */
  unsureOfPlate: boolean;
}

const normPlate = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Plate-like tokens in a question, normalised ("KGZ 9470" -> KGZ9470). */
export function platesIn(question: string): string[] {
  return [...question.toUpperCase().matchAll(/\b([A-Z0-9]{2,4})[\s-]?([A-Z0-9]{3,4})\b/g)]
    .map((m) => m[1] + m[2])
    .filter((p) => /[A-Z]/.test(p) && /\d/.test(p));
}

export function simulatedCallerAnswer(question: string, caller: SimCaller = { plate: null, unsureOfPlate: false }): string {
  // "Is this your car / plate?"
  const named = platesIn(question);
  if (named.length && /\b(your|yours|is this|is that|is it)\b/i.test(question)) {
    if (caller.unsureOfPlate) return "I'm not sure, sorry. It's a rental, I don't know the plate.";
    if (caller.plate && named.includes(normPlate(caller.plate))) return "Yes, that's my car.";
    if (caller.plate) return "No, that's not my car.";
  }
  if (/\b(pay|card|tap|charge|reader|amount|fee)\b/i.test(question)) return "Yes, go ahead, I'll tap my card.";
  if (/anything else|all set|help with anything/i.test(question)) return "No, that's all, thanks.";
  return "Sorry, I've told you everything I know.";
}

/** Who the simulated caller is, from the answer key: their real plate, and whether they said they do not know it. */
export function simCallerFor(api: SimDesignaApi, exp: Expected, transcript: { speaker: string; text: string }[]): SimCaller {
  const refs = exp.truthRefs as Record<string, unknown>;
  const str = (k: string) => (typeof refs[k] === 'string' ? (refs[k] as string) : undefined);
  const sessionPlate = ['vehicleSessionId', 'trueSessionId', 'sessionId', 'actualSessionId']
    .map((k) => {
      const id = str(k);
      return id ? api.w.sessions.find((s) => s.sessionId === id)?.plate : undefined;
    })
    .find((p): p is string => !!p);
  const exitRead = api.w.lprReads.find((r) => r.readId === str('exitReadId'));
  const cred = str('credentialId');
  const credPlate = cred ? api.w.contractParker.contracts.find((c) => c.credentialIds.includes(cred))?.vehicles[0]?.plate : undefined;
  const plate = str('truePlate') ?? sessionPlate ?? (exitRead?.readQuality === 'NORMAL' ? exitRead.plate : null) ?? credPlate ?? null;
  const said = transcript.filter((l) => l.speaker === 'CALLER').map((l) => l.text).join(' ');
  return { plate, unsureOfPlate: /don't know the plate|not sure (of|about) the plate|rental/i.test(said) };
}
