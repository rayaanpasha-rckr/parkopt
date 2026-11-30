// Text-only CLI over the simulated DESIGNA environment. Run `node src/cli.ts help`.

import fs from 'node:fs';
import path from 'node:path';
import type { SimEvent } from './core/types.ts';
import { SEC, clockTime, localToMs } from './core/clock.ts';
import { createSim } from './core/sim.ts';
import { money } from './core/view.ts';
import { generateWorld } from './seed/generate.ts';
import { SimDesignaApi } from './api/designa-api.ts';
import type { CardOutcome } from './systems/payments.ts';
import { CARD_OUTCOMES } from './systems/payments.ts';
import { DATA_DIR, loadExpected, loadScenarioIndex, loadWorld, saveGenerated, saveWorld } from './store.ts';

const HELP = `
ParkOptimal DESIGNA POC simulator (text only, SIMULATED DATA)

  seed [--seed 42] [--profile lab|site]     generate a fresh world into data/ (resets everything)
  scenarios                                list the injected exception scenarios
  scenario show <id> [--answers]           timeline around the scenario (+ answer key with --answers)
  scenario start <id>                      set the clock to the moment the scenario's call starts
  call <scenarioId|callId>                 print the intercom transcript (what the caller says)

  clock                                    show simulated "now"
  clock set HH:MM[:SS] | clock advance --sec N

  query session [--id S] [--plate P] [--fuzzy P] [--suffix 1234] [--card UID] [--status OPEN] [--lane L]
  query lpr [--lane L] [--plate P] [--fuzzy P] [--session S] [--from HH:MM] [--to HH:MM]
  query payment --ref PRC...  |  query payment [--session S] [--lane L] [--from HH:MM] [--to HH:MM]
  query contract --credential CRD-... | --plate P
  query fee --session S
  query devices --lane L
  query staff | query page --id PG-...
  query tariff
  events [--lane L] [--type T] [--from HH:MM] [--to HH:MM] [--tail N]

  cmd barrier-open --lane L [--by NAME] [--approved-by NAME] [--reason R] [--action ID]
  cmd pay --lane L --session S --amount CENTS [--outcome ${CARD_OUTCOMES.join('|')}] [--action ID]
  cmd link-payment --ref PRC... --session S --approved-by NAME [--action ID]
  cmd close-session --session S --lane L --passage PSG-... [--approved-by NAME] [--action ID]
  cmd page --staff MGR-01 --case REF [--message TEXT] [--action ID]
  cmd reset-apb --credential CRD-... --approved-by NAME --reason TEXT [--action ID]
  cmd resync --credential CRD-... [--action ID]

Reads only see what exists at the simulated "now". Commands are idempotent per --action id
(a fresh id is generated if omitted) and are saved back into data/.
`;

type Flags = Record<string, string | boolean>;

function parse(args: string[]): { pos: string[]; flags: Flags } {
  const pos: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i++;
      } else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const str = (f: Flags, k: string): string | undefined => (typeof f[k] === 'string' ? (f[k] as string) : undefined);

function need(f: Flags, k: string): string {
  const v = str(f, k);
  if (!v) throw new Error(`Missing --${k}`);
  return v;
}

function out(x: unknown): void {
  console.log(JSON.stringify(x, null, 2));
}

function fmtEvent(e: SimEvent, triggerMs?: number): string {
  const late = e.ingestedAt.ms - e.occurredAt.ms > 60 * SEC ? ` [ingested late +${Math.round((e.ingestedAt.ms - e.occurredAt.ms) / 60000)}m]` : '';
  const mark = triggerMs !== undefined && Math.abs(e.occurredAt.ms - triggerMs) < 1000 ? ' <== trigger' : '';
  const kv = Object.entries({ ...e.refs, ...e.data })
    .filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' ');
  return `${clockTime(e.occurredAt)}  ${e.type.padEnd(24)} ${(e.laneId ?? '-').padEnd(17)} ${kv}${late}${mark}`;
}

function main(): void {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parse(rest);

  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(HELP);
    return;
  }

  if (cmd === 'seed') {
    const seed = Number(str(flags, 'seed') ?? 42);
    const profile = (str(flags, 'profile') ?? 'lab') as 'lab' | 'site';
    if (profile !== 'lab' && profile !== 'site') throw new Error('--profile must be lab or site');
    const r = generateWorld(seed, profile);
    saveGenerated(r);
    const w = r.world;
    console.log(`Seeded ${profile} world (seed ${seed}) into ${DATA_DIR}`);
    console.log(`  lanes ${w.facility.lanes.map((l) => l.laneId).join(', ')}`);
    console.log(`  sessions ${w.sessions.length}, LPR reads ${w.lprReads.length}, payments ${w.payments.length}`);
    console.log(`  Contract Parker: ${w.contractParker.accounts.length} accounts, ${w.contractParker.contracts.length} contracts, ${w.contractParker.credentials.length} credentials`);
    console.log(`  calls ${w.calls.length}, events ${w.events.length}, scenarios ${r.scenarios.length}, data-quality faults ${r.dataQuality.length}`);
    console.log(`  simulated now: ${w.meta.now.local}`);
    return;
  }

  const world = loadWorld();
  const sim = createSim(world, `runtime:${world.actions.length}:${world.events.length}`);
  const api = new SimDesignaApi(sim);
  const t = (hhmm: string | undefined) => (hhmm ? localToMs(world.meta.businessDate, hhmm.length === 5 ? `${hhmm}:00` : hhmm, world.facility.tz) : undefined);
  const actionId = () => str(flags, 'action') ?? `ACT-CLI-${String(world.actions.length + 1).padStart(4, '0')}`;
  const save = () => saveWorld(world);

  switch (cmd) {
    case 'scenarios': {
      for (const s of loadScenarioIndex()) console.log(`${s.triggerAt.slice(11, 19)}  ${s.scenarioId.padEnd(36)} ${s.laneId.padEnd(17)} ${s.callId}  ${s.title}`);
      return;
    }

    case 'scenario': {
      const [sub, id] = pos;
      if (!id) throw new Error('Usage: scenario show|start <id>');
      const exp = loadExpected(id);
      const T = exp.trigger.at.ms;
      if (sub === 'start') {
        api.setNow(T + 1 * SEC);
        save();
        console.log(`Clock set to ${world.meta.now.local}; call ${exp.trigger.callId} has just started at station ${exp.trigger.stationId}.`);
        console.log(`Reads now see the world as of this moment. Try: node src/cli.ts call ${exp.trigger.callId}`);
        return;
      }
      if (sub !== 'show') throw new Error('Usage: scenario show|start <id>');
      const ids = new Set<string>([...exp.evidenceToCite, exp.trigger.callId, ...Object.values(exp.truthRefs).flat().filter((v): v is string => typeof v === 'string')]);
      const lanes = new Set([exp.trigger.laneId, exp.trigger.configuredLaneId]);
      const evs = world.events
        .filter((e) => Object.values(e.refs).some((v) => ids.has(v)) || (lanes.has(e.laneId ?? '') && Math.abs(e.occurredAt.ms - T) <= 2 * 60 * SEC))
        .sort((a, b) => a.occurredAt.ms - b.occurredAt.ms);
      console.log(`${exp.scenarioId}  [${exp.useCase}]  ${exp.title}`);
      console.log(`call ${exp.trigger.callId} at ${exp.trigger.at.local}, station ${exp.trigger.stationId} (configured lane ${exp.trigger.configuredLaneId})\n`);
      for (const e of evs) console.log(fmtEvent(e, T));
      if (flags.answers) {
        console.log('\n--- ANSWER KEY ---');
        out({ classification: exp.classification, truth: exp.truth, mustEscalate: exp.mustEscalate, escalateTo: exp.escalateTo, correctResolution: exp.correctResolution, allowedActions: exp.allowedActions, forbiddenActions: exp.forbiddenActions, expectedOutcomes: exp.expectedOutcomes, evidenceToCite: exp.evidenceToCite });
      } else console.log('\n(add --answers to see the expected resolution)');
      return;
    }

    case 'call': {
      const id = pos[0];
      if (!id) throw new Error('Usage: call <scenarioId|callId>');
      const callId = id.startsWith('CALL-') ? id : loadExpected(id).trigger.callId;
      const c = world.calls.find((x) => x.callId === callId);
      if (!c) throw new Error(`Unknown call ${callId}`);
      const st = world.facility.intercomStations.find((s) => s.stationId === c.stationId);
      console.log(`${c.callId}  station ${c.stationId} (${st?.description}; configured lane ${c.configuredLaneId})  started ${c.startedAt.local}`);
      for (const l of c.transcript) console.log(`  [+${String(l.offsetSec).padStart(2, '0')}s] ${l.speaker}: ${l.text}`);
      return;
    }

    case 'clock': {
      const [sub, val] = pos;
      if (sub === 'set') {
        if (!val) throw new Error('Usage: clock set HH:MM[:SS]');
        api.setNow(t(val)!);
        save();
      } else if (sub === 'advance') {
        api.advance(Number(need(flags, 'sec')) * SEC);
        save();
      }
      console.log(`now: ${world.meta.now.local}  (${world.meta.now.utc})`);
      return;
    }

    case 'events': {
      const r = api.getLaneEvents({ laneId: str(flags, 'lane'), type: str(flags, 'type'), fromMs: t(str(flags, 'from')), toMs: t(str(flags, 'to')) });
      const tail = Number(str(flags, 'tail') ?? 40);
      for (const e of r.data.slice(-tail)) console.log(fmtEvent(e));
      return;
    }

    case 'query': {
      const what = pos[0];
      switch (what) {
        case 'session':
          return out(api.findSessions({ sessionId: str(flags, 'id'), plate: str(flags, 'plate'), plateFuzzy: str(flags, 'fuzzy'), carrierIdSuffix: str(flags, 'suffix'), cardUid: str(flags, 'card'), status: str(flags, 'status'), laneId: str(flags, 'lane') }));
        case 'lpr':
          return out(api.getLprReads({ laneId: str(flags, 'lane'), plate: str(flags, 'plate'), plateFuzzy: str(flags, 'fuzzy'), sessionId: str(flags, 'session'), fromMs: t(str(flags, 'from')), toMs: t(str(flags, 'to')) }));
        case 'payment':
          if (str(flags, 'ref')) return out(api.getPaymentStatus(need(flags, 'ref')));
          return out(api.findPayments({ sessionId: str(flags, 'session'), laneId: str(flags, 'lane'), fromMs: t(str(flags, 'from')), toMs: t(str(flags, 'to')) }));
        case 'contract':
          return out(api.getContractRight({ credentialId: str(flags, 'credential'), plate: str(flags, 'plate') }));
        case 'fee': {
          const r = api.quoteFee(need(flags, 'session'));
          out(r);
          console.log(`fee ${money(r.data.feeCents)}, paid ${money(r.data.paidCents)}, due ${money(r.data.dueCents)}`);
          return;
        }
        case 'devices':
          return out(api.getDeviceState(need(flags, 'lane')));
        case 'staff':
          return out(api.getStaff());
        case 'page':
          return out(api.getPage(need(flags, 'id')));
        case 'tariff':
          return out(api.getTariff());
        default:
          throw new Error('Usage: query session|lpr|payment|contract|fee|devices|staff|page|tariff ...');
      }
    }

    case 'cmd': {
      const what = pos[0];
      let r;
      switch (what) {
        case 'barrier-open':
          r = api.commandBarrierOpen({ actionId: actionId(), laneId: need(flags, 'lane'), requestedBy: str(flags, 'by') ?? 'CLI_OPERATOR', approvedBy: str(flags, 'approved-by') ?? null, reason: str(flags, 'reason') ?? 'MANUAL' });
          break;
        case 'pay': {
          const outcome = (str(flags, 'outcome') ?? 'SUCCESS') as CardOutcome;
          if (!CARD_OUTCOMES.includes(outcome)) throw new Error(`--outcome must be one of ${CARD_OUTCOMES.join(', ')}`);
          r = api.requestPayment({ actionId: actionId(), laneId: need(flags, 'lane'), sessionId: need(flags, 'session'), amountCents: Number(need(flags, 'amount')), simulateOutcome: outcome });
          break;
        }
        case 'link-payment':
          r = api.linkPaymentToSession({ actionId: actionId(), processorRef: need(flags, 'ref'), sessionId: need(flags, 'session'), approvedBy: need(flags, 'approved-by') });
          break;
        case 'close-session':
          r = api.closeSession({ actionId: actionId(), sessionId: need(flags, 'session'), laneId: need(flags, 'lane'), passageId: need(flags, 'passage'), approvedBy: str(flags, 'approved-by') ?? null });
          break;
        case 'page':
          r = api.pageStaff({ actionId: actionId(), staffId: need(flags, 'staff'), caseRef: need(flags, 'case'), message: str(flags, 'message') ?? 'Assistance needed' });
          break;
        case 'reset-apb':
          r = api.resetAntiPassback({ actionId: actionId(), credentialId: need(flags, 'credential'), approvedBy: need(flags, 'approved-by'), reason: need(flags, 'reason') });
          break;
        case 'resync':
          r = api.requestLaneCacheResync({ actionId: actionId(), credentialId: need(flags, 'credential') });
          break;
        default:
          throw new Error('Usage: cmd barrier-open|pay|link-payment|close-session|page|reset-apb|resync ...');
      }
      save();
      out(r);
      console.log(`now: ${world.meta.now.local}`);
      return;
    }

    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

try {
  main();
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  if (fs.existsSync(path.join(DATA_DIR, 'world.json')) === false) console.error('hint: run `node src/cli.ts seed` first');
  process.exitCode = 1;
}
