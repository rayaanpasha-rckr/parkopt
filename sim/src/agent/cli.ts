// AI agent CLI.
//   node src/agent/cli.ts run <scenarioId> [--approve ask|all|none] [--save]
//   node src/agent/cli.ts ask --station ICM-X01 --at 17:40 --text "I lost my ticket" [--approve ...]
//   node src/agent/cli.ts eval [--only UC03] [--approve all|none]
// Env: OPENAI_API_KEY, optional OPENAI_MODEL, OPENAI_REASONING, OPENAI_BASE_URL. See src/agent/llm.ts.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { SimDesignaApi } from '../api/designa-api.ts';
import { localToMs, SEC, stamp } from '../core/clock.ts';
import { createSim } from '../core/sim.ts';
import type { World } from '../core/types.ts';
import { DATA_DIR, loadScenarioIndex, loadWorld, saveWorld } from '../store.ts';
import { llmConfig } from './llm.ts';
import { handleCall, type CaseResult } from './orchestrator.ts';
import type { Approver } from './tools.ts';
import { score } from './score.ts';

// Load sim/.env if present (OPENAI_API_KEY, OPENAI_MODEL...). Real environment variables win.
try {
  process.loadEnvFile(path.resolve(import.meta.dirname, '../../.env'));
} catch { /* no .env file: use the environment */ }

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function approverFor(mode: string): Approver {
  if (mode === 'all') return async (role) => `AUTO-${role}`;
  if (mode === 'none') return async () => null;
  return async (role, what) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = (await rl.question(`\n  ** ${role} APPROVAL NEEDED: ${what}\n     approve? [y/N] `)).trim().toLowerCase();
    rl.close();
    return a === 'y' || a === 'yes' ? `HUMAN-${role}` : null;
  };
}

/** Put the clock just after the caller finished speaking. */
function startCall(api: SimDesignaApi, world: World, callId: string): void {
  const c = world.calls.find((x) => x.callId === callId);
  if (!c) throw new Error(`Unknown call ${callId}`);
  const last = Math.max(0, ...c.transcript.map((l) => l.offsetSec));
  api.setNow(c.startedAt.ms + (last + 1) * SEC);
}

function printResult(r: CaseResult): void {
  console.log(`\n=== ${r.caseRef}  ${r.useCase}  (${r.steps} turns, ${r.tokens.prompt} in / ${r.tokens.cached} cached / ${r.tokens.completion} out tokens)`);
  if (r.error) console.log(`ERROR: ${r.error}`);
  for (const a of r.actions) console.log(`  ${a.at} ${a.action.padEnd(24)} ${a.gate.padEnd(22)} ${a.executed ? 'executed' : a.reason ?? ''}`);
  if (r.resolution) {
    const x = r.resolution;
    console.log(`classification: ${x.classification}`);
    console.log(`summary:        ${x.summary}`);
    console.log(`escalated:      ${x.escalated}${x.escalatedTo ? ` -> ${x.escalatedTo}` : ''}`);
    console.log(`evidence:       ${x.evidenceIds?.join(', ')}`);
    console.log(`outcomes:       ${JSON.stringify(x.outcomes)}`);
    console.log(`say to caller:  "${x.customerReply}"`);
  }
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const approve = flag(args, 'approve') ?? (cmd === 'eval' ? 'all' : 'ask');
  const cfg = llmConfig();

  if (cmd === 'run' || cmd === 'ask') {
    const world = loadWorld();
    const api = new SimDesignaApi(createSim(world, `agent:${world.actions.length}`));
    let callId: string;
    if (cmd === 'run') {
      const id = args[0];
      if (!id || id.startsWith('--')) throw new Error('Usage: run <scenarioId>');
      const row = loadScenarioIndex().find((s) => s.scenarioId === id);
      if (!row) throw new Error(`Unknown scenario ${id}`);
      callId = row.callId;
      startCall(api, world, callId);
    } else {
      const text = flag(args, 'text');
      const stationId = flag(args, 'station') ?? 'ICM-X01';
      const at = flag(args, 'at');
      if (!text || !at) throw new Error('Usage: ask --station ICM-X01 --at HH:MM[:SS] --text "what the caller says"');
      const st = world.facility.intercomStations.find((x) => x.stationId === stationId);
      if (!st) throw new Error(`Unknown station ${stationId}`);
      const ms = localToMs(world.meta.businessDate, at.length === 5 ? `${at}:00` : at, world.facility.tz);
      callId = `CALL-LIVE-${String(world.calls.length + 1).padStart(4, '0')}`;
      world.calls.push({
        callId, stationId, configuredLaneId: st.configuredLaneId, startedAt: stamp(ms, world.facility.tz), endedAt: stamp(ms + 120 * SEC, world.facility.tz),
        channel: 'INTERCOM', mediaRef: 'typed', transcript: [{ offsetSec: 0, speaker: 'CALLER', text }],
      });
      api.setNow(ms + SEC);
    }
    console.log(`model ${cfg.model} @ ${cfg.baseUrl}\ncall ${callId}, now ${api.now().local}`);
    const r = await handleCall(api, { callId, caseRef: `CASE-${callId.replace('CALL-', '')}`, approver: approverFor(approve), trace: (l) => console.log(l), cfg });
    printResult(r);
    if (args.includes('--save')) {
      saveWorld(world);
      console.log('\nWorld saved (run `node src/cli.ts seed` to reset).');
    }
    return;
  }

  if (cmd === 'eval') {
    const only = flag(args, 'only');
    const rows = loadScenarioIndex().filter((s) => !only || s.scenarioId.startsWith(only));
    console.log(`Evaluating ${rows.length} scenario(s) with ${cfg.model}; approvals: ${approve}\n`);
    const results = [];
    for (const row of rows) {
      const world = loadWorld(); // fresh world per scenario
      const api = new SimDesignaApi(createSim(world, `eval:${row.scenarioId}`));
      startCall(api, world, row.callId);
      const r = await handleCall(api, { callId: row.callId, caseRef: `CASE-${row.scenarioId}`, approver: approverFor(approve), cfg });
      const sc = score(r, row.scenarioId, api);
      results.push({ ...sc, run: r });
      const c = sc.checks;
      console.log(`${sc.pass ? 'PASS' : 'FAIL'}  ${row.scenarioId.padEnd(36)} uc:${c.useCase ? 'ok' : 'X '} esc:${c.escalation ? 'ok' : 'X '} forbidden:${c.noForbidden ? 'ok' : sc.forbiddenHits.join('+')} cust:${c.customerOutcome ? 'ok' : 'X '} closed:${c.sessionActuallyClosed ? 'ok' : 'X '} evid:${sc.evidence} out:${sc.outcomes}  ${sc.gotClassification ?? r.error ?? ''}`);
    }
    const passed = results.filter((x) => x.pass).length;
    console.log(`\n${passed}/${results.length} passed`);
    const dir = path.join(DATA_DIR, 'agent-runs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `eval-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify({ model: cfg.model, baseUrl: cfg.baseUrl, approve, results }, null, 2));
    console.log(`Full transcripts of actions + scores: ${file}`);
    return;
  }

  console.log(`Usage:
  node src/agent/cli.ts run <scenarioId> [--approve ask|all|none] [--save]
  node src/agent/cli.ts ask --station ICM-X01 --at 17:40 --text "I lost my ticket" [--approve ask|all|none]
  node src/agent/cli.ts eval [--only UC03] [--approve all|none]`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
