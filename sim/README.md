# DESIGNA POC simulator (text only)

A seeded, deterministic fake of the POC environment, so the AI exception handling can be built and
tested before the Houston lab, DESIGNA APIs and Contract Parker access exist. **All data is simulated.**

Requires Node 23.6+ (runs the TypeScript directly). No npm install, no dependencies.

```
node src/cli.ts seed                      # lab profile: 1 entry + 1 exit lane (default seed 42)
node src/cli.ts seed --profile site       # site profile: 2 entry + 2 exit lanes
node src/cli.ts scenarios                 # the 22 injected exceptions
node src/cli.ts scenario show UC03-timeout-after-capture [--answers]
node src/cli.ts help                      # every command
npm test
```

## What is simulated

| System | Stands in for | Notes |
|---|---|---|
| Lanes & devices | DESIGNA lane controllers | barrier, LPR camera, loop detector, intercom, ticket device, credential reader; mock card reader on exits |
| Sessions | Abacus | CardUID (canonical), CardCarrierID, plate, entry/exit, OPEN/PAID/CLOSED, history |
| LPR | cameras | confidence, candidates, vehicle descriptor, `imageCaption` = text stand-in for the image |
| Payments | mock card reader + processor | SUCCESS / DECLINE / TIMEOUT_AFTER_SUCCESS / DUPLICATE / DELAYED; cents only; tokens, never card numbers |
| Tariff | site rate schedule | `TRF-2026.11-v1`: 15 min grace, $4/h, $28/day, $40 lost ticket (manager only) |
| Contract Parker | monthly parkers | accounts, contracts, credentials, anti-passback; plus the **lane cache** that can go stale |
| Intercom | call stations | each call has a caller transcript; station-to-lane mapping can be wrong |
| Staff / PHQ | managers, account team, finance | paging with separate delivery and acknowledgement; shifts and unavailability |
| Event log | integration event stream | local + UTC time on every event; duplicate and late deliveries injected |

## The 22 scenarios (business date 2026-11-23, 17:00 to 18:24, every 4 minutes)

- **UC01 Lost/unreadable ticket:** plate match, no verified entry, damaged ticket, ambiguous plate
- **UC02 Exit LPR mismatch:** OCR misread at entry, exit no-read, possible ticket swap, read not linked
- **UC03 Payment failure:** declined, timeout after capture, duplicate charge, delayed status, paid but not posted
- **UC04 Monthly credential:** stale lane cache, expired, suspended, anti-passback missed exit, conflicting contracts
- **UC05 Intercom triage:** misdial, caller wants a human, station mapped to wrong lane, manager no response

Each has an answer key in `data/scenarios/<id>/expected.json`: classification, the truth, evidence ids to cite,
allowed actions with the approval each needs, forbidden actions, escalation, and the four expected outcomes
(customer / physical / financial / session). **Don't give these files to the AI under test.**

## Replaying a scenario

The clock matters: reads only see records and events that exist (and were ingested) at simulated "now".

```
node src/cli.ts scenario start UC03-timeout-after-capture   # clock -> the moment the call starts
node src/cli.ts call UC03-timeout-after-capture
node src/cli.ts events --lane HOU-LAB-EXIT-01 --from 17:30
node src/cli.ts query payment --session PS-000058
node src/cli.ts cmd link-payment --ref <PRC...> --session PS-000058 --approved-by OPS
node src/cli.ts cmd barrier-open --lane HOU-LAB-EXIT-01 --approved-by OPS --reason PAID_VERIFIED
```

Commands are idempotent per `--action` id and are saved into `data/`. Run `seed` again to reset.
(IDs like `PS-000058` are from seed 42, lab profile.)

## Layout

```
src/core/       clock (local+UTC stamps), seeded rng, ids, event log, types
src/systems/    facility, sessions, lpr, payments, tariff, gate, lane, contracts, intercom, staff
src/seed/       flows (normal entry/exit), baseline day, scenarios/uc01..uc05, generate
src/api/        designa-api.ts: the DesignaApi interface + SimDesignaApi
src/cli.ts      text CLI
rules/          draft versioned site rules per workflow (uc01..uc05.json)
data/           generated output (world.json, events.jsonl, scenarios/)
```

`DesignaApi` is the boundary the AI tool layer should code against. Every read returns `{data, source, sourceIds, asOf}`.
Every command needs an `actionId`. A real DESIGNA adapter would implement the same interface later.
Fields starting with `_sim` are simulator truth and are never returned by the API.

## Known simplifications
- Only one business day. No cash, discounts/validations or reservations (out of POC scope).
- Anti-passback state is current state, not as-of the clock. Session and payment reads are as-of the clock.
- Payment type codes 150-154 per card brand are a simulation assumption, pending DESIGNA confirmation.
- Lab vs site topology follows the plan body (1+1 lab) and the assumed live site (2+2). The architecture section's 2+2 "test environment" is the `site` profile.

## AI agent (orchestration layer)

`src/agent/` handles an intercom call end to end with an open model over any OpenAI-compatible API
(default: Groq). No dependencies.

1. **Triage**: the caller's words plus the last 3 minutes of lane events go to the model, which picks UC01-UC05.
2. **SOP**: `rules/ucXX.json` for that use case goes into the agent's instructions.
3. **Resolve**: the model investigates with read tools, acts with action tools, then submits a resolution.
4. **Safety gate** (`guard.ts`): every action is checked in code. Actions outside the SOP are blocked, approvals
   come from the SOP (OPERATOR / MANAGER asks a human), and hard rules are enforced: no new charge while a
   payment is captured or pending, no exit release unless the session is PAID, barrier only on the case lane.

```
$env:GROQ_API_KEY = "..."                     # PowerShell; optional LLM_MODEL, LLM_BASE_URL
node src/agent/cli.ts run UC03-timeout-after-capture            # you approve/deny actions at the prompt
node src/agent/cli.ts ask --station ICM-X01 --at 17:40 --text "I lost my ticket"
node src/agent/cli.ts eval                                      # all 22 scenarios, scored vs the answer keys
node src/agent/cli.ts eval --only UC03 --approve none           # what happens if humans refuse everything
```

**Web UI:** `npm run ui`, then open http://localhost:3000. It's just a chat box: describe your problem as the customer.
The first message is matched to the closest of the 22 planted situations, so the lane really has that problem; approvals appear inline.
The full staff view (AI steps, approvals, escalations, take over the call) is at http://localhost:3000/console.

The agent never reads `expected.json`; the eval reads it only afterwards to score. Runs don't change `data/`
unless you pass `--save`. Eval reports go to `data/agent-runs/`.
Gemini: put `GEMINI_API_KEY=...` in `.env` (defaults to `gemini-3.5-flash-lite,gemini-3.8-flash`, falling back when one is overloaded; override with `LLM_MODEL`).
To run offline later: `LLM_BASE_URL=http://localhost:11434/v1` and `LLM_MODEL=qwen3:8b` (Ollama).
