# DESIGNA POC simulator (text only)

A seeded, deterministic fake of the POC environment, so the AI exception handling can be built and
tested before the Houston lab, DESIGNA APIs and Contract Parker access exist. **All data is simulated.**

Requires Node 23.6+ (runs the TypeScript directly). No npm install, no dependencies.

```
node src/cli.ts seed                      # lab profile: 1 entry + 1 exit lane (default seed 42)
node src/cli.ts seed --profile site       # site profile: 2 entry + 2 exit lanes
node src/cli.ts scenarios                 # the 23 injected exceptions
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

## The 23 scenarios (business date 2026-11-23, 17:00 to 18:28, every 4 minutes)

- **UC01 Lost/unreadable ticket:** plate match, no verified entry, damaged ticket, ambiguous plate, already paid (machine kept the ticket; listed last so the other slots do not move)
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

`src/agent/` handles an intercom call end to end with OpenAI (default `gpt-6-luna`, the cheapest non-deprecated OpenAI text model; reasoning effort `low`). No dependencies.

1. **Trigger** (`plates.ts`): when the caller opens the chat, the latest LPR reads on the station's lane (since the last
   car drove off) are shown. One car: "is this yours?". Several cars, or a low-confidence read with OCR look-alikes:
   "which one is yours?". None: the caller types it. "Not sure" is allowed and recorded as such.
2. **Action loop** (`orchestrator.ts`): each turn the model gets a static system prompt (workflows, action catalog,
   rules; identical on every call, so OpenAI caches it) plus a compact case state: time, confirmed plate, current lane
   transaction, the chosen workflow's SOP, the dialog, and one line per action already taken. It replies
   `{"why":"...","do":[{"a":"<action>","p":{...}}]}` with up to 4 actions; code runs them and asks again until
   `submit_resolution`. The first action is usually `set_workflow` (UC01-UC05), which loads `rules/ucXX.json`.
3. **Compact context** (`context.ts`): every API result is reduced to one line that keeps ids and decision fields
   (roughly 400 tokens of case state per turn, instead of raw JSON and an ever-growing chat history).
4. **Customer records search** (`find_customer_records`): one read-only call that gathers every session, plate read,
   card payment and monthly right tied to a plate, card UID, printed card number or credential. Each record says how it
   matched (exact, or OCR look-alike `~`), and `SIGNALS` lists what must be checked before acting: `AMBIGUOUS`,
   `LOOKALIKE_ONLY`, `CAPTURED_NOT_POSTED`, `PAYMENT_UNKNOWN`, `LANE_CACHE_DIFFERS`, `CONFLICTING_CONTRACTS`...
   A record found is evidence, never permission: releasing the car still goes through the safety gate.
5. **Safety gate** (`guard.ts`): every action is checked in code. Actions outside the SOP are blocked, approvals
   come from the SOP (OPERATOR / MANAGER asks a human), and hard rules are enforced: no new charge while a
   payment is captured or pending, no exit release unless the session is PAID, barrier only on the case lane.

```
# sim/.env: OPENAI_API_KEY=...  optional OPENAI_MODEL, OPENAI_REASONING (minimal|low|medium|high), OPENAI_BASE_URL
node src/agent/cli.ts run UC03-timeout-after-capture            # you approve/deny actions at the prompt
node src/agent/cli.ts ask --station ICM-X01 --at 17:40 --text "I lost my ticket"
node src/agent/cli.ts eval                                      # all 23 scenarios, scored vs the answer keys
node src/agent/cli.ts eval --only UC03 --approve none           # what happens if humans refuse everything
```

**Proof report:** `node src/agent/proof.ts --seeds 5` runs the AI on 5 freshly generated versions of every situation
(new cars, plates, times, amounts) and writes `reports/proof-report.md`: % handled correctly, % fully automated,
correct handoffs, cost and time per call, and a **safety audit** read from the simulator's own records after each call
(double charges, cars let out unpaid, actions on another customer's session, "car left" or "visit closed" claims
the records do not back up, forbidden actions). Misses are graded by severity. Results are saved as they finish
(`data/agent-runs/proof/`), so an interrupted run continues; `--report-only` rebuilds the report without AI calls,
`--approve none` tests what happens when staff refuse everything. When the AI asks the caller something, a simple
simulated caller (`simcaller.ts`) answers: it agrees to pay, knows its own plate from the answer key (says "not sure"
if the transcript says it doesn't know it, e.g. a rental), and otherwise has nothing to add. Tune on one seed range
(`--seed-base 1000`) and check on another the fixes never saw (`--seed-base 5000`).

**Web UI:** `npm run ui`, then open http://localhost:3000. Pick a situation (top right; `?s=<scenarioId>` also works),
press Start, confirm your plate, then describe the problem. Routine OPERATOR approvals are automatic on this page;
manager decisions show Approve / Decline. Next to the conversation, a **live case file** shows the work as it happens:
which back-office systems are being queried, records read, findings (e.g. "money taken but never posted"), the AI's
reasoning at each step, and every safety-gate decision. It is built only from the agent's real events (`web/casefile.js`).
The start page shows the headline of the last proof report (`/api/proof`), labelled as simulated. The staff view (AI steps, approvals, escalations, take over the call) is at
http://localhost:3000/console.

The agent never reads `expected.json`; the eval reads it only afterwards to score. CLI runs and evals have no caller
to confirm a plate, so the agent gets the lane's reads marked as unconfirmed. Runs don't change `data/` unless you
pass `--save`. Eval reports go to `data/agent-runs/`.
