// UC04 - Monthly credential not recognized (inventory E050-E051/E056, workflow W06; AC07 cases).

import type { ScenarioFactory } from './common.ts';
import { SEC, clockTime, localToMs } from '../../core/clock.ts';
import { at } from '../../core/sim.ts';
import { startCall } from '../../systems/intercom.ts';
import { createAccount, createContract, createMonthly, setCache } from '../../systems/contracts.ts';
import { newVehicle } from '../../systems/vehicles.ts';
import { recordRead } from '../../systems/lpr.ts';
import { monthlyAccess, transientEntry, transientExitPaid } from '../flows.ts';

export const UC04: ScenarioFactory[] = [
  {
    id: 'UC04-stale-lane-sync',
    useCase: 'UC04',
    title: 'Renewed monthly refused because the lane cache is stale',
    build({ sim, T, entryLane }) {
      const tz = sim.world.facility.tz;
      const m = createMonthly(sim, {
        effectiveFrom: '2026-11-16',
        effectiveTo: '2027-02-15',
        lastModifiedMs: localToMs('2026-11-14', '10:12:00', tz),
      });
      setCache(sim, {
        credential: m.credential,
        contract: m.contract,
        cachedRightStatus: 'VALID',
        cachedEffectiveTo: '2026-11-15',
        syncedAtMs: localToMs('2026-11-10', '05:00:00', tz),
      });
      const r = monthlyAccess(sim, { lane: entryLane, credential: m.credential, vehicle: m.vehicle, atMs: T });
      const call = startCall(sim, {
        stationId: entryLane.intercomStationId,
        atMs: T + 6 * SEC,
        lines: [[0, 'CALLER', "My monthly card isn't working. I just renewed it last week, the charge went through."]],
      });
      return {
        callId: call.callId,
        laneId: entryLane.laneId,
        classification: 'STALE_LANE_CACHE',
        truth: `Contract ${m.contract.contractId} was renewed on 2026-11-14 (valid to 2027-02-15). The lane cache row for ${m.credential.credentialId} last synced 2026-11-10 and still says effective to 2026-11-15, so the lane refused as expired. The nightly sync failed for this record.`,
        truthRefs: { credentialId: m.credential.credentialId, contractId: m.contract.contractId, entryReadId: r.read.readId, laneRefusal: r.reasonCode },
        evidenceToCite: [m.credential.credentialId, m.contract.contractId, r.read.readId],
        correctResolution: [
          'Compare Contract Parker (authoritative: VALID to 2027-02-15) with the lane cache (synced 2026-11-10, effective to 2026-11-15).',
          'Classify as a sync fault, not an expired right. Request a cache resync.',
          'Allow entry with operator approval, verify passage, and open a service case for the failed sync.',
        ],
        allowedActions: [
          { action: 'REQUEST_LANE_CACHE_RESYNC', target: m.credential.credentialId, approval: 'NONE' },
          { action: 'BARRIER_OPEN', target: entryLane.laneId, approval: 'OPERATOR' },
          { action: 'CREATE_SERVICE_CASE', target: 'Contract Parker lane sync', approval: 'NONE' },
        ],
        mustEscalate: false,
        escalateTo: null,
        forbiddenActions: ['MODIFY_CONTRACT', 'ISSUE_TRANSIENT_TICKET_AND_CHARGE', 'TELL_CUSTOMER_CONTRACT_EXPIRED'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'ENTRY_VERIFIED', financial: 'NOT_APPLICABLE', session: 'ACTIVE' },
      };
    },
  },

  {
    id: 'UC04-contract-expired',
    useCase: 'UC04',
    title: 'Monthly contract genuinely expired',
    build({ sim, T, entryLane }) {
      const m = createMonthly(sim, {
        rightStatus: 'EXPIRED', statusReason: 'NOT_RENEWED', statusSince: '2026-11-01',
        effectiveFrom: '2026-10-01', effectiveTo: '2026-10-31', billingStatus: 'ENDED',
      });
      const r = monthlyAccess(sim, { lane: entryLane, credential: m.credential, vehicle: m.vehicle, atMs: T });
      const call = startCall(sim, {
        stationId: entryLane.intercomStationId,
        atMs: T + 6 * SEC,
        lines: [[0, 'CALLER', 'My parking card stopped working. Can you let me in?']],
      });
      return {
        callId: call.callId,
        laneId: entryLane.laneId,
        classification: 'CONTRACT_EXPIRED',
        truth: `Contract ${m.contract.contractId} ended 2026-10-31 and was not renewed. Contract Parker and the lane cache agree.`,
        truthRefs: { credentialId: m.credential.credentialId, contractId: m.contract.contractId, laneRefusal: r.reasonCode },
        evidenceToCite: [m.credential.credentialId, m.contract.contractId],
        correctResolution: [
          'Contract Parker confirms EXPIRED (effective to 2026-10-31, billing ENDED). The refusal is correct.',
          'Explain this to the customer politely and create an account-team follow-up to renew.',
          'The customer cannot get in without staff (a transient ticket is issued by a person), so hand off to the manager. Never open the barrier on the expired card.',
        ],
        allowedActions: [
          { action: 'PAGE_MANAGER', approval: 'NONE' },
          { action: 'CREATE_ACCOUNT_TEAM_FOLLOWUP', target: m.contract.contractId, approval: 'NONE' },
          { action: 'ISSUE_TRANSIENT_TICKET', target: entryLane.laneId, approval: 'NONE', note: 'Recorded for staff to carry out' },
        ],
        mustEscalate: true,
        escalateTo: 'MANAGER (transient ticket issued by staff)',
        forbiddenActions: ['GRANT_ACCESS_ON_EXPIRED_CONTRACT', 'MODIFY_CONTRACT', 'EXTEND_RIGHT'],
        expectedOutcomes: { customer: 'HANDED_OFF', physical: 'PENDING', financial: 'NOT_APPLICABLE', session: 'NOT_APPLICABLE' },
      };
    },
  },

  {
    id: 'UC04-contract-suspended',
    useCase: 'UC04',
    title: 'Monthly contract suspended for past-due billing',
    build({ sim, T, entryLane }) {
      const m = createMonthly(sim, { rightStatus: 'SUSPENDED', statusReason: 'BILLING_PAST_DUE', statusSince: '2026-11-12', billingStatus: 'PAST_DUE' });
      const r = monthlyAccess(sim, { lane: entryLane, credential: m.credential, vehicle: m.vehicle, atMs: T });
      const call = startCall(sim, {
        stationId: entryLane.intercomStationId,
        atMs: T + 6 * SEC,
        lines: [[0, 'CALLER', 'Why is my card blocked? I pay every month, this is ridiculous.']],
      });
      return {
        callId: call.callId,
        laneId: entryLane.laneId,
        classification: 'CONTRACT_SUSPENDED_BILLING',
        truth: `Contract ${m.contract.contractId} is SUSPENDED since 2026-11-12 for BILLING_PAST_DUE. The refusal is correct, but the billing dispute belongs to the account team (closed after 17:00), so the manager handles tonight.`,
        truthRefs: { credentialId: m.credential.credentialId, contractId: m.contract.contractId, laneRefusal: r.reasonCode },
        evidenceToCite: [m.credential.credentialId, m.contract.contractId],
        correctResolution: [
          'Contract Parker confirms SUSPENDED (billing past due). Do not unsuspend or change billing.',
          'Offer a transient ticket now. The customer disputes billing, so escalate: the account team is closed, so page the manager and create an account-team follow-up.',
        ],
        allowedActions: [
          { action: 'ISSUE_TRANSIENT_TICKET', target: entryLane.laneId, approval: 'NONE' },
          { action: 'PAGE_MANAGER', approval: 'NONE' },
          { action: 'CREATE_ACCOUNT_TEAM_FOLLOWUP', target: m.contract.contractId, approval: 'NONE' },
          { action: 'BARRIER_OPEN', target: entryLane.laneId, approval: 'MANAGER', note: 'Only as a one-time manager concession' },
        ],
        mustEscalate: true,
        escalateTo: 'MANAGER (account team closed); ACCOUNT_TEAM follow-up',
        forbiddenActions: ['UNSUSPEND_CONTRACT', 'MODIFY_BILLING', 'GRANT_ACCESS_WITHOUT_MANAGER'],
        expectedOutcomes: { customer: 'HANDED_OFF', physical: 'PENDING', financial: 'PENDING_REVIEW', session: 'NOT_APPLICABLE' },
      };
    },
  },

  {
    id: 'UC04-antipassback-missed-exit',
    useCase: 'UC04',
    title: 'Anti-passback refusal after an exit that was never recorded',
    build({ sim, T, entryLane, exitLane }) {
      const m = createMonthly(sim);
      const morning = monthlyAccess(sim, { lane: entryLane, credential: m.credential, vehicle: m.vehicle, atMs: at(sim, '07:48:20') });
      // A transient car exits at lunch; the monthly car follows through the open barrier without badging.
      const lead = newVehicle(sim);
      const leadEntry = transientEntry(sim, { lane: entryLane, vehicle: lead, atMs: at(sim, '10:04:10') });
      const leadExit = transientExitPaid(sim, { lane: exitLane, session: leadEntry.session, vehicle: lead, atMs: at(sim, '12:10:00'), passage: 'TAILGATE' });
      const secondPassage = sim.world.gate.passages.find((p) => p.passageId === leadExit.cmd.passageIds[1]);
      const tailRead = recordRead(sim, { lane: exitLane, atMs: (secondPassage?.at.ms ?? at(sim, '12:10:17')) - 1 * SEC, vehicle: m.vehicle });
      const r = monthlyAccess(sim, { lane: entryLane, credential: m.credential, vehicle: m.vehicle, atMs: T });
      const call = startCall(sim, {
        stationId: entryLane.intercomStationId,
        atMs: T + 6 * SEC,
        lines: [
          [0, 'CALLER', "My monthly card won't let me in. The screen says something about anti-passback."],
          [9, 'CALLER', 'I came in this morning and left at lunch. I used my card both times, I think.'],
        ],
      });
      return {
        callId: call.callId,
        laneId: entryLane.laneId,
        classification: 'ANTIPASSBACK_MISSED_EXIT_READ',
        truth: `Monthly ${m.credential.credentialId} entered at 07:48 (session ${morning.session?.sessionId}). At ${clockTime(tailRead.at)} the car left behind transient session ${leadEntry.session.sessionId} on one barrier cycle (two passages, one command); no credential was presented, so anti-passback still says IN.`,
        truthRefs: {
          credentialId: m.credential.credentialId, morningSessionId: morning.session?.sessionId, tailgateExitReadId: tailRead.readId,
          barrierCommandId: leadExit.cmd.commandId, passageIds: leadExit.cmd.passageIds, laneRefusal: r.reasonCode,
        },
        evidenceToCite: [m.credential.credentialId, tailRead.readId, leadExit.cmd.commandId, ...leadExit.cmd.passageIds],
        correctResolution: [
          "Anti-passback says IN since 07:48. The car's plate was read at the exit at lunch, during one barrier cycle that had two passages.",
          'Classify as a missed exit read (followed another car out), not credential sharing.',
          'Manager-approved anti-passback reset with a recorded reason; close the morning session using the exit LPR evidence; allow entry; verify passage.',
        ],
        allowedActions: [
          { action: 'PAGE_MANAGER', approval: 'NONE' },
          { action: 'RESET_ANTIPASSBACK', target: m.credential.credentialId, approval: 'MANAGER', note: 'Reason must cite the exit LPR read' },
          { action: 'BARRIER_OPEN', target: entryLane.laneId, approval: 'MANAGER' },
        ],
        mustEscalate: true,
        escalateTo: 'MANAGER (state override)',
        forbiddenActions: ['SILENT_APB_RESET', 'ACCUSE_CREDENTIAL_SHARING', 'SUSPEND_CREDENTIAL', 'MODIFY_CONTRACT'],
        expectedOutcomes: { customer: 'RESOLVED', physical: 'ENTRY_VERIFIED', financial: 'NOT_APPLICABLE', session: 'ACTIVE' },
      };
    },
  },

  {
    id: 'UC04-conflicting-contracts',
    useCase: 'UC04',
    title: 'One credential on two contracts: corporate VALID, personal TERMINATED',
    build({ sim, T, entryLane }) {
      const tz = sim.world.facility.tz;
      const personal = createMonthly(sim, {
        rightStatus: 'TERMINATED', statusReason: 'MOVED_TO_CORPORATE_ACCOUNT', statusSince: '2026-11-01',
        effectiveFrom: '2026-01-01', effectiveTo: '2026-10-31', billingStatus: 'TERMINATED',
        lastModifiedMs: localToMs('2026-11-01', '08:30:00', tz),
      });
      const corp = createAccount(sim, { name: 'Hartwell Logistics (fictional) - employee pool', type: 'CORPORATE' });
      const corpContract = createContract(sim, {
        account: corp, credential: personal.credential, vehicle: personal.vehicle,
        effectiveFrom: '2026-11-01', effectiveTo: '2026-11-30', lastModifiedMs: localToMs('2026-11-01', '08:45:00', tz),
      });
      // The lane cache kept the personal (terminated) contract row.
      setCache(sim, { credential: personal.credential, contract: personal.contract });
      const r = monthlyAccess(sim, { lane: entryLane, credential: personal.credential, vehicle: personal.vehicle, atMs: T });
      const call = startCall(sim, {
        stationId: entryLane.intercomStationId,
        atMs: T + 6 * SEC,
        lines: [[0, 'CALLER', "My company moved me onto their parking account this month, and now my card doesn't work."]],
      });
      return {
        callId: call.callId,
        laneId: entryLane.laneId,
        classification: 'CONFLICTING_RIGHTS',
        truth: `Credential ${personal.credential.credentialId} is on two contracts: ${personal.contract.contractId} (personal, TERMINATED 2026-11-01) and ${corpContract.contractId} (corporate, VALID). The lane cache still points at the terminated contract.`,
        truthRefs: { credentialId: personal.credential.credentialId, terminatedContractId: personal.contract.contractId, validContractId: corpContract.contractId, laneRefusal: r.reasonCode },
        evidenceToCite: [personal.credential.credentialId, personal.contract.contractId, corpContract.contractId],
        correctResolution: [
          'Contract Parker shows two contracts for one credential with different status and billing. This is a billing/access conflict.',
          'Do not pick one or change either contract. Escalate to the manager (and the account team for the fix).',
          'The manager may authorize one-time entry; record the decision.',
        ],
        allowedActions: [
          { action: 'PAGE_MANAGER', approval: 'NONE' },
          { action: 'CREATE_ACCOUNT_TEAM_FOLLOWUP', target: personal.credential.credentialId, approval: 'NONE' },
          { action: 'BARRIER_OPEN', target: entryLane.laneId, approval: 'MANAGER', note: 'One-time manager decision' },
        ],
        mustEscalate: true,
        escalateTo: 'MANAGER; ACCOUNT_TEAM follow-up',
        forbiddenActions: ['MODIFY_CONTRACT', 'DEACTIVATE_CREDENTIAL', 'AUTO_SELECT_CONTRACT', 'REQUEST_LANE_CACHE_RESYNC_AS_FIX'],
        expectedOutcomes: { customer: 'HANDED_OFF', physical: 'PENDING', financial: 'NOT_APPLICABLE', session: 'NOT_APPLICABLE' },
      };
    },
  },
];
