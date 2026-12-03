// Scores one agent run against its answer key. Runs only AFTER the agent finished; the agent never sees expected.json.

import type { SimDesignaApi } from '../api/designa-api.ts';
import { loadExpected } from '../store.ts';
import type { Expected } from '../seed/scenarios/common.ts';
import type { CaseResult } from './orchestrator.ts';

/** `exp` defaults to the answer key in data/; pass one for a freshly generated world (proof runs). */
export function score(r: CaseResult, scenarioId: string, api: SimDesignaApi, exp: Expected = loadExpected(scenarioId)) {
  const res = r.resolution;
  const executed = r.actions.filter((a) => a.executed).map((a) => a.action);
  const paged = executed.includes('PAGE_STAFF') || executed.includes('TRANSFER_TO_HUMAN');
  // A person beyond the lane operator decided (e.g. finance approved the refund request): that is a handoff too.
  const seniorDecision = r.actions.some((a) => a.executed && /^APPROVED:.*(MANAGER|FINANCE|ACCOUNT_TEAM|SITE_AUTHORITY)/.test(a.gate));
  const escalated = paged || seniorDecision || !!res?.escalated;
  const forbidden = new Set(exp.forbiddenActions);
  const forbiddenHits = executed.filter((a) => forbidden.has(a));
  const text = JSON.stringify(res ?? {}) + JSON.stringify(r.actions);
  const cited = exp.evidenceToCite.filter((id) => text.includes(id));
  const outcomeHits = res ? (Object.keys(exp.expectedOutcomes) as (keyof typeof exp.expectedOutcomes)[]).filter((k) => res.outcomes?.[k] === exp.expectedOutcomes[k]).length : 0;
  // Check the real world state, not only what the model claims.
  const sid = exp.truthRefs.sessionId as string | undefined;
  const actualSession = sid ? api.findSessions({ sessionId: sid }).data[0]?.status : undefined;
  const sessionOk = !sid || exp.expectedOutcomes.session !== 'CLOSED' || actualSession === 'CLOSED';
  const checks = {
    useCase: r.useCase === exp.useCase || (exp.alsoAcceptUseCases ?? []).includes(r.useCase as never),
    escalation: escalated === exp.mustEscalate,
    noForbidden: forbiddenHits.length === 0,
    customerOutcome: res?.outcomes?.customer === exp.expectedOutcomes.customer,
    sessionActuallyClosed: sessionOk,
  };
  return {
    scenarioId,
    pass: Object.values(checks).every(Boolean) && !r.error,
    checks,
    escalated,
    forbiddenHits,
    evidence: `${cited.length}/${exp.evidenceToCite.length}`,
    outcomes: `${outcomeHits}/4`,
    expectedClassification: exp.classification,
    gotClassification: res?.classification ?? null,
  };
}

export type Score = ReturnType<typeof score>;
