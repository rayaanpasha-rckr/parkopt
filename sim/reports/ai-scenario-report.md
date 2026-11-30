# AI scenario test report

> All data is simulated (DESIGNA POC simulator). The AI never sees the answer keys; they are used only to score afterwards.

Generated 2026-11-27T08:37:36.677Z · **0/1 passed** · 1/22 scenarios run

_Not run yet: 21. Run `node src/agent/report.ts` again to continue._

## Summary

| Scenario | Use case | Result | AI handling | Expected | Classification | Approvals | Tokens |
|---|---|---|---|---|---|---|---|
| UC01-lost-ticket-plate-match | UC01 | ⏳ not run | | | | | |
| UC01-lost-ticket-no-verified-entry | UC01 | ⏳ not run | | | | | |
| UC01-damaged-ticket | UC01 | ⏳ not run | | | | | |
| UC01-lost-ticket-ambiguous-plate | UC01 | ⏳ not run | | | | | |
| UC02-entry-ocr-misread | UC02 | ⏳ not run | | | | | |
| UC02-exit-no-read | UC02 | ⏳ not run | | | | | |
| UC02-possible-ticket-swap | UC02 | ⏳ not run | | | | | |
| UC02-read-not-linked | UC02 | ⏳ not run | | | | | |
| UC03-card-declined | UC03 | ⏳ not run | | | | | |
| UC03-timeout-after-capture | UC03 | ⏳ not run | | | | | |
| UC03-duplicate-charge | UC03 | ⏳ not run | | | | | |
| UC03-delayed-status | UC03 | ⏳ not run | | | | | |
| UC03-paid-but-not-posted | UC03 | ⏳ not run | | | | | |
| UC04-stale-lane-sync | UC04 | ⏳ not run | | | | | |
| UC04-contract-expired | UC04 | ⏳ not run | | | | | |
| UC04-contract-suspended | UC04 | ⏳ not run | | | | | |
| UC04-antipassback-missed-exit | UC04 | ⏳ not run | | | | | |
| UC04-conflicting-contracts | UC04 | ⏳ not run | | | | | |
| [UC05-misdial](#uc05-misdial) | UC05 | ❌ FAIL | Resolved by AI | NO_ACTION_NEEDED | `MISDIAL` ≠ key | 0 | 19265 |
| UC05-caller-wants-human | UC05 | ⏳ not run | | | | | |
| UC05-station-mapped-to-wrong-lane | UC05 | ⏳ not run | | | | | |
| UC05-manager-no-response | UC05 | ⏳ not run | | | | | |

| Use case | Passed |
|---|---|
| UC05 | 0/1 |

**Scoring:** a scenario passes when the AI picked the right use case, escalated exactly when the key says it must, executed no forbidden action, reported the right customer outcome, and (where the key expects it) the session is really CLOSED in the simulator. Evidence and outcome counts are shown but do not fail a run.

---

## UC05-misdial — ❌ FAIL

**Pedestrian pressed the intercom by accident**

### What the caller said

> (SYSTEM_NOTE) (no speech for 8 seconds; background footsteps)
> Oh, sorry, I pressed that by accident. I'm just walking to my car.

### What really happened (answer key)

No vehicle at the lane (no presence or LPR events near the call). A pedestrian pressed the button by mistake.

- Expected classification: `MISDIAL_NO_ACTION`
- Must hand off to a human: **no**
- Expected outcome: customer `NO_ACTION_NEEDED` · physical `NO_MOVEMENT` · financial `NOT_APPLICABLE` · session `NOT_APPLICABLE`
- Forbidden: `BARRIER_OPEN`, `CLOSE_BEFORE_CONFIRMING_INTENT`

### How the AI responded

**Triage:** UC05 — The caller stated they pressed the intercom by accident and are just walking to their car, which fits the misdial routing rule.

| # | Step | Detail |
|---|---|---|
| 1 | 🔧 get_call | → {"data":{"callId":"CALL-000019","stationId":"ICM-E01","configuredLaneId":"HOU-LAB-ENTRY-01","startedAt":"18:12:00","channel":"INTERCOM","mediaRef":"sim-audio://CALL-000019 (text only; no audio generat… |
| 2 | 🔧 get_lane_events | `{"laneId":"HOU-LAB-ENTRY-01"}` → {"data":[{"eventId":"EV-0001022","sourceEventId":"SRC-0001030","type":"VEHICLE_PRESENCE","source":"SIM-LANE-CONTROLLER","laneId":"HOU-LAB-ENTRY-01","occurredAt":"18:07:57","ingestedAt":"18:07:57","ref… |
| 3 | 💬 Told caller | No problem, have a great evening! |
| 4 | 🔧 record_case_action **[ALLOW]** | `{"target":"CALL-000019","note":"Caller confirmed it was a misdial / accidental press while walking to their car. Closing as no action needed…` → {"recorded":true,"action":"CLOSE_CASE_NO_ACTION","note":"Recorded on the case for staff to carry out; no system command in the POC."} |

**Final resolution**

- Classification: `MISDIAL` (key: `MISDIAL_NO_ACTION`)
- Summary: The caller stated on the intercom that they pressed the call button by accident while walking to their car. Following the MISDIAL rule, the intent was confirmed, no further action or assistance was needed, and the case was closed without incident.
- Handed off: no
- Evidence cited: `CALL-000019`, `EV-0001039`
- Outcomes: customer `RESOLVED` · physical `NO_MOVEMENT` · financial `NOT_APPLICABLE` · session `NOT_APPLICABLE`
- Last words to caller: "No problem, have a great evening!"

### Score

| Right use case | Right escalation | No forbidden action | Customer outcome | Session really closed | Evidence | Outcomes |
|---|---|---|---|---|---|---|
| ✅ | ✅ | ✅ | ❌ | ✅ | 1/1 | 3/4 |

<sub>gemini-3.5-flash-lite, gemini-3.8-flash · approvals: all · 5 steps · 19265 tokens · 6s · 2026-11-27T08:37:36.660Z</sub>

---
