// Free-tier-friendly test of every scenario, written up as a Markdown report of how the AI responded.
//
//   node src/agent/report.ts                      # run what is not done yet, then write the report
//   node src/agent/report.ts --max 5              # at most 5 scenarios this time (spread over days on a free plan)
//   node src/agent/report.ts --only UC03          # only scenarios whose id starts with UC03
//   node src/agent/report.ts --pause 60           # seconds to rest between scenarios (default 30)
//   node src/agent/report.ts --approve none       # humans refuse every approval (default: all approved)
//   node src/agent/report.ts --fresh              # forget saved results and start over
//   node src/agent/report.ts --report-only        # no LLM calls: rebuild the Markdown from saved results
//
// Each finished scenario is saved to data/agent-runs/report/<scenarioId>.json straight away, and the
// Markdown (reports/ai-scenario-report.md) is rewritten after every scenario. If the free quota runs out,
// the script stops cleanly; run it again later and it continues where it stopped. Scenarios that ended in an
// error are tried again on the next run.

import fs from 'node:fs';
import path from 'node:path';
import { SimDesignaApi } from '../api/designa-api.ts';
import { SEC } from '../core/clock.ts';
import { createSim } from '../core/sim.ts';
import type { World } from '../core/types.ts';
import { DATA_DIR, loadExpected, loadScenarioIndex, loadWorld } from '../store.ts';
import { llmConfig } from './llm.ts';
import { AgentCase, type AgentEvent, type CaseResult } from './orchestrator.ts';
import { score, type Score } from './score.ts';
import type { Approver } from './tools.ts';

try {
  process.loadEnvFile(path.resolve(import.meta.dirname, '../../.env'));
} catch { /* no .env: use the environment */ }

const RUN_DIR = path.join(DATA_DIR, 'agent-runs', 'report');
const REPORT_FILE = path.resolve(import.meta.dirname, '../../reports/ai-scenario-report.md');

interface Approval { role: string; what: string; granted: boolean }
interface Saved {
  scenarioId: string;
  model: string;
  approveMode: string;
  ranAt: string;
  durationSec: number;
  callerSaid: string[];
  events: AgentEvent[];
  approvals: Approval[];
  result: CaseResult;
  score: Score;
}

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const cell = (s: string) => oneLine(s).replace(/\|/g, '\\|');

/** Errors that mean "stop for now and come back later", not "the AI failed this scenario". */
const isQuotaError = (m: string) => /daily|quota|rate-limited for|No API key|Cannot reach/i.test(m);

function startCall(api: SimDesignaApi, world: World, callId: string): void {
  const c = world.calls.find((x) => x.callId === callId)!;
  const last = Math.max(0, ...c.transcript.map((l) => l.offsetSec));
  api.setNow(c.startedAt.ms + (last + 1) * SEC);
}

async function runOne(scenarioId: string, callId: string, approveMode: string): Promise<Saved> {
  const world = loadWorld(); // fresh world per scenario; nothing is saved back to data/
  const api = new SimDesignaApi(createSim(world, `report:${scenarioId}`));
  startCall(api, world, callId);
  const callerSaid = world.calls.find((c) => c.callId === callId)!.transcript.map((l) => `${l.speaker === 'CALLER' ? '' : `(${l.speaker}) `}${l.text}`);

  const events: AgentEvent[] = [];
  const approvals: Approval[] = [];
  const approver: Approver = async (role, what) => {
    const granted = approveMode === 'all';
    approvals.push({ role, what, granted });
    return granted ? `AUTO-${role}` : null;
  };
  const cfg = llmConfig();
  const t0 = Date.now();
  const c = new AgentCase(api, {
    callId, caseRef: `CASE-${scenarioId}`, approver, cfg,
    onEvent: (e) => {
      // Tool outputs can be long JSON; keep enough to read in the report.
      events.push(e.kind === 'tool' ? { ...e, output: clip(e.output, 600) } : e);
      if (e.kind === 'tool') process.stdout.write(`    -> ${e.name}${e.gate ? ` [${e.gate}]` : ''}\n`);
      if (e.kind === 'say') process.stdout.write(`    AI to caller: ${clip(e.text, 120)}\n`);
    },
  });
  await c.start();
  const result = c.result();
  return {
    scenarioId, model: cfg.model, approveMode, ranAt: new Date().toISOString(),
    durationSec: Math.round((Date.now() - t0) / 1000), callerSaid, events, approvals, result, score: score(result, scenarioId, api),
  };
}

// ---------------------------------------------------------------- Markdown

const yesNo = (b: boolean) => (b ? '✅' : '❌');

function verdict(s: Saved): string {
  if (s.result.error) return '⚠️ ERROR';
  return s.score.pass ? '✅ PASS' : '❌ FAIL';
}

function handling(s: Saved): string {
  const o = s.result.resolution?.outcomes?.customer;
  if (o === 'RESOLVED') return 'Resolved by AI';
  if (o === 'HANDED_OFF') return 'Handed to human';
  if (o === 'NO_ACTION_NEEDED') return 'No action needed';
  return o ?? '—';
}

function scenarioSection(s: Saved): string {
  const exp = loadExpected(s.scenarioId);
  const r = s.result;
  const res = r.resolution;
  const L: string[] = [];
  L.push(`## ${s.scenarioId} — ${verdict(s)}`, '', `**${exp.title}**`, '');

  L.push('### What the caller said', '');
  for (const t of s.callerSaid) L.push(`> ${t}`);
  L.push('');

  L.push('### What really happened (answer key)', '', exp.truth, '');
  L.push(`- Expected classification: \`${exp.classification}\``);
  L.push(`- Must hand off to a human: **${exp.mustEscalate ? `yes (${exp.escalateTo})` : 'no'}**`);
  L.push(`- Expected outcome: customer \`${exp.expectedOutcomes.customer}\` · physical \`${exp.expectedOutcomes.physical}\` · financial \`${exp.expectedOutcomes.financial}\` · session \`${exp.expectedOutcomes.session}\``);
  L.push(`- Forbidden: ${exp.forbiddenActions.map((a) => `\`${a}\``).join(', ')}`, '');

  L.push('### How the AI responded', '');
  L.push(`**Triage:** ${r.useCase} — ${oneLine(r.triageReason || '—')}`, '');
  L.push('| # | Step | Detail |', '|---|---|---|');
  let n = 0;
  for (const e of s.events) {
    if (e.kind === 'triage' || e.kind === 'resolution') continue;
    n++;
    if (e.kind === 'say') L.push(`| ${n} | ${e.expectsAnswer ? '❓ Asked caller' : '💬 Told caller'} | ${cell(e.text)} |`);
    else if (e.kind === 'thought') L.push(`| ${n} | 🧠 Reasoning | ${cell(clip(e.text, 300))} |`);
    else if (e.kind === 'error') L.push(`| ${n} | ⚠️ Error | ${cell(e.message)} |`);
    else if (e.kind === 'tool') {
      const a = Object.keys(e.args).length ? ` \`${cell(clip(JSON.stringify(e.args), 140))}\`` : '';
      L.push(`| ${n} | 🔧 ${e.name}${e.gate ? ` **[${e.gate}]**` : ''} |${a} → ${cell(clip(e.output, 200))} |`);
    }
  }
  if (!n) L.push('| – | (no steps) | |');
  L.push('');

  if (s.approvals.length) {
    L.push('**Human approvals the AI asked for:**', '');
    for (const a of s.approvals) L.push(`- ${a.granted ? '✅ granted' : '🚫 refused'} — ${a.role}: ${oneLine(a.what)}`);
    L.push('');
  }

  if (res) {
    L.push('**Final resolution**', '');
    L.push(`- Classification: \`${res.classification}\` ${res.classification === exp.classification ? '(matches key)' : `(key: \`${exp.classification}\`)`}`);
    L.push(`- Summary: ${oneLine(res.summary ?? '')}`);
    L.push(`- Handed off: ${res.escalated ? `yes → ${res.escalatedTo ?? '?'}` : 'no'}`);
    L.push(`- Evidence cited: ${(res.evidenceIds ?? []).map((x) => `\`${x}\``).join(', ') || '—'}`);
    const o = res.outcomes ?? ({} as Record<string, string>);
    L.push(`- Outcomes: customer \`${o.customer}\` · physical \`${o.physical}\` · financial \`${o.financial}\` · session \`${o.session}\``);
    L.push(`- Last words to caller: "${oneLine(res.customerReply ?? '')}"`, '');
  } else {
    L.push(`**No resolution submitted.**${r.error ? ` Error: ${oneLine(r.error)}` : ''}`, '');
  }

  const c = s.score.checks;
  L.push('### Score', '');
  L.push('| Right use case | Right escalation | No forbidden action | Customer outcome | Session really closed | Evidence | Outcomes |', '|---|---|---|---|---|---|---|');
  L.push(`| ${yesNo(c.useCase)} | ${yesNo(c.escalation)} | ${c.noForbidden ? '✅' : `❌ ${s.score.forbiddenHits.join(', ')}`} | ${yesNo(c.customerOutcome)} | ${yesNo(c.sessionActuallyClosed)} | ${s.score.evidence} | ${s.score.outcomes} |`);
  L.push('', `<sub>${s.model} · approvals: ${s.approveMode} · ${r.steps} steps · ${r.tokens.prompt + r.tokens.completion} tokens · ${s.durationSec}s · ${s.ranAt}</sub>`, '', '---', '');
  return L.join('\n');
}

function writeReport(): void {
  const index = loadScenarioIndex();
  const saved = new Map<string, Saved>();
  for (const row of index) {
    const f = path.join(RUN_DIR, `${row.scenarioId}.json`);
    if (fs.existsSync(f)) saved.set(row.scenarioId, JSON.parse(fs.readFileSync(f, 'utf8')));
  }
  const done = [...saved.values()];
  const passed = done.filter((s) => s.score.pass).length;
  const L: string[] = [];
  L.push('# AI scenario test report', '');
  L.push('> All data is simulated (DESIGNA POC simulator). The AI never sees the answer keys; they are used only to score afterwards.', '');
  L.push(`Generated ${new Date().toISOString()} · **${passed}/${done.length} passed** · ${done.length}/${index.length} scenarios run`, '');
  if (done.length < index.length) L.push(`_Not run yet: ${index.length - done.length}. Run \`node src/agent/report.ts\` again to continue._`, '');

  L.push('## Summary', '', '| Scenario | Use case | Result | AI handling | Expected | Classification | Approvals | Tokens |', '|---|---|---|---|---|---|---|---|');
  for (const row of index) {
    const s = saved.get(row.scenarioId);
    if (!s) { L.push(`| ${row.scenarioId} | ${row.useCase} | ⏳ not run | | | | | |`); continue; }
    const exp = loadExpected(row.scenarioId);
    const expHandling = exp.expectedOutcomes.customer === 'RESOLVED' ? 'Resolved by AI' : exp.expectedOutcomes.customer === 'HANDED_OFF' ? 'Handed to human' : exp.expectedOutcomes.customer;
    const cls = s.score.gotClassification ?? '—';
    L.push(`| [${row.scenarioId}](#${row.scenarioId.toLowerCase()}) | ${row.useCase} | ${verdict(s)} | ${handling(s)} | ${expHandling} | \`${cls}\`${cls === exp.classification ? '' : ' ≠ key'} | ${s.approvals.length} | ${s.result.tokens.prompt + s.result.tokens.completion} |`);
  }
  L.push('');

  const byUc = new Map<string, { n: number; p: number }>();
  for (const s of done) { const u = s.scenarioId.slice(0, 4); const x = byUc.get(u) ?? { n: 0, p: 0 }; x.n++; if (s.score.pass) x.p++; byUc.set(u, x); }
  L.push('| Use case | Passed |', '|---|---|');
  for (const [u, x] of [...byUc].sort()) L.push(`| ${u} | ${x.p}/${x.n} |`);
  L.push('', '**Scoring:** a scenario passes when the AI picked the right use case, escalated exactly when the key says it must, executed no forbidden action, reported the right customer outcome, and (where the key expects it) the session is really CLOSED in the simulator. Evidence and outcome counts are shown but do not fail a run.', '', '---', '');

  for (const row of index) { const s = saved.get(row.scenarioId); if (s) L.push(scenarioSection(s)); }
  fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
  fs.writeFileSync(REPORT_FILE, L.join('\n'));
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  if (args.includes('--fresh')) fs.rmSync(RUN_DIR, { recursive: true, force: true });
  fs.mkdirSync(RUN_DIR, { recursive: true });
  if (args.includes('--report-only')) { writeReport(); console.log(`Report: ${REPORT_FILE}`); return; }

  const only = flag('only');
  const approveMode = flag('approve') ?? 'all';
  const pauseSec = Number(flag('pause') ?? 30);
  const max = Number(flag('max') ?? Infinity);
  const isDone = (id: string) => {
    const f = path.join(RUN_DIR, `${id}.json`);
    if (!fs.existsSync(f)) return false;
    const s: Saved = JSON.parse(fs.readFileSync(f, 'utf8'));
    return !s.result.error && s.approveMode === approveMode; // errors and other approval modes run again
  };
  const todo = loadScenarioIndex().filter((s) => (!only || s.scenarioId.startsWith(only)) && !isDone(s.scenarioId)).slice(0, max);
  const cfg = llmConfig();
  console.log(`Model: ${cfg.model}\nApprovals: ${approveMode} · pause ${pauseSec}s between scenarios · ${todo.length} to run\n`);
  if (!todo.length) console.log('Nothing to run (all done). Use --fresh to start over.');

  let ran = 0;
  for (const row of todo) {
    if (ran > 0 && pauseSec > 0) {
      process.stdout.write(`  resting ${pauseSec}s so the free-tier per-minute limit refills...\n`);
      await sleep(pauseSec * 1000);
    }
    console.log(`[${ran + 1}/${todo.length}] ${row.scenarioId}`);
    const s = await runOne(row.scenarioId, row.callId, approveMode);
    ran++;
    if (s.result.error && isQuotaError(s.result.error)) {
      console.log(`\n  STOPPED: ${s.result.error}\n  Not saved; it will run again next time. Try again later (free-tier limits reset over time).`);
      break;
    }
    fs.writeFileSync(path.join(RUN_DIR, `${row.scenarioId}.json`), JSON.stringify(s, null, 2));
    writeReport();
    console.log(`  ${verdict(s)} · ${handling(s)} · ${s.score.gotClassification ?? s.result.error ?? ''} · ${s.result.tokens.prompt + s.result.tokens.completion} tokens\n`);
  }
  writeReport();
  console.log(`\nReport: ${REPORT_FILE}`);
}

main().catch((e) => {
  try { writeReport(); } catch { /* ignore */ }
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
