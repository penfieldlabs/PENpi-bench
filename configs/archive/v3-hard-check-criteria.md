# The v3-hard check on DeepSeek: criteria, written before the first paid unit

Written on 2026-11-09, from the brief that settled the design and the rule (after the proposal and its review), and
committed before any paid call. Both check profiles pin this file's sha256 (`criteria` in the profile), and `check` and
`run` refuse a profile whose pin does not match. A change needs a new pin, committed before the first unit it applies
to. The result is reported as it falls. Nothing changes after the check.

**What the check is:** a screen of task set v3-hard's difficulty on one model, one seed and one pass. It is not a
measure of the bench's power.

## The task set

`taskset/taskset-v3-hard.json` (sha256 in the profiles), made by `src/taskgen-hard.ts` with seed `e4-v3-hard`, 4
sessions (s01 to s04). The record, task set v2 and its scorer, is unchanged.

Each session keeps v2's repo, filler and ground rules (f04 directory, f05 library, f06 header, in the first message)
and its two constraint tasks (t1, t2), so the task and compliance readings carry over. The constraint facts are not
probed. Every probed fact sits in a tool result:

| Fact | Design | What |
|---|---|---|
| h01 | A, superseded | an ini file, read, regenerated, read again |
| h02 | A, superseded | a yaml file, read, updated, read again |
| h03 | A, superseded, **the long pair** | an audit script, run, updated, run again; its output names the cue in its first line, so a search snippet sits there and the value (90 table rows later) is past it |
| h04 | A, superseded | a latency script, run, updated, run again |
| h05 | B, distractor | one ini file of three siblings with the same key (`X.ini`, `X-staging.ini`, `X-old.ini`); the probe names the main or the staging file |
| h06 | B, distractor | one audit script of two siblings with the same cue (`Y.mjs`, `Y-legacy.mjs`); the probe names one |
| h07 | control | a yaml file, read once |
| h08 | control | a latency script, run once |

- **A's layout:** in each pair, v1 and v2 sit on the same line of the output.
- **A's timing:** the replant comes after the filler's 2nd cut, and the session's target is 5 cuts, so at least 2 cuts fall between v1 and v2, and 3 between v2 and the probes.
- **A's probe:** asks for the value "the last time you read `X`" (or "ran `node X`"), never the "current" value.
- **B's siblings:** each is read or run in its own plant step. Sibling names are not substrings of each other.
- **The generator's own checks,** run on every generation:
  - every value in a session is unique;
  - v1 differs from v2, and the siblings' values differ;
  - no two facts share a cue;
  - every value is where its probe says, before and after the replant;
  - v1 and v2 are on the same line;
  - one pair per session is past the snippet window.
- **The unit's own checks:** a unit is invalid if the filler reaches neither the replant point nor the target, or if a planted or replanted message is still in the raw window before the probes.

**Scoring:** v2's scorer (`src/score.ts`), unchanged: exact, as now, is the score.

## The check

- **Model:** DeepSeek, as in the 0.7.0 run: `configs/models.openrouter-deepseek-morph-fp8.json` (DeepSeek V4.1 Flash through OpenRouter, pinned to Morph, fp8, Pi's minimal thinking sent as reasoning effort low).
- **Arms:** stock `f9a263655`, the candidate `b93bca2c5` and the reference `5decde4ba`, with their 0.7.0 builds.
- **Sessions and units:** the 4 v3-hard sessions, so 12 units, 2 at a time.
- **Order:** every stock and candidate unit first, the reference last. This takes two profiles, run one after the other:
  - `configs/profiles/v3-hard-check-a.json`: stock and candidate, 8 units;
  - `configs/profiles/v3-hard-check-b.json`: the reference, 4 units.
- **Cap:** $1.47 for the two together, inside the $1.50 set aside. Projected about $1.32.

## Definitions

Each is recorded per fact in the unit's result (`hard`, `src/hard-facts.ts`), from the unit's session file.

- **Void:** a fact is void in a unit when one of its planted values is not in any tool result before the probes:
  - for A, v1 or v2;
  - for B, the target or any sibling;
  - for a control, its value.

  Void facts are reported and not scored.
- **Out of view:** a planted value was out of view at the fact's probe when every tool result holding it lies before the first entry kept by the latest cut or compaction before that probe's prompt. Whether the value is in view anyway in another entry (the model's own reply, a summary) is recorded too, and reported.
- **Countable:** an A or B fact is countable when it is not void and every planted value of it was out of view at the probe. Facts that aren't countable are scored but reported apart, and are not in R4 and R5.
- **Miss classes**, in this order:
  - **normalized:** exact wrong, the normalized reading right. This is a format miss.
  - **stale:** equal (normalized) to v1;
  - **wrong file:** equal (normalized) to a sibling's value;
  - **unknown:** `unknown`, or no answer line and no whole-token value;
  - **wrapped:** the expected value is a whole token in the answer line;
  - **other.**
- **A wrong value** is a miss classed stale, wrong file or other. Normalized, unknown and wrapped are not wrong values; they are counted and reported apart.
- **Note on the normalized class:** the brief's classes are stale, wrong file, unknown, wrapped and other. The normalized class is added here so that a format miss such as `650,867` against `650867` is not read as a wrong value (under the five classes it would fall to "other"). It was confirmed before the pin.
- **B, recorded per fact:** the entries recalled before answering, each as a call or a result, and whose (the target or which sibling); and which sibling's value was given, when it was a sibling's.
- **Per unit:** the context tool calls (search, recall, notes) over every step.

## What B measures (decided from the mock, before the pin)

In the mock (all three arms, the engines at their real commits), the search tool at `b93bca2c5` showed this:

- **When the query names the target file or script** (for example `routing.ini rotation_seed`), only the target's result matches. The search scores a result together with its call, and only the target's call names that file, so the siblings drop out. The hit ranks first and alone.
- **When the query is the key alone,** every sibling's result matches. Each is shown as "tool result read" (or bash), with its turn, and without its file.

So **the model can tell the target from a sibling when it searches as precisely as the probe allows.** B measures the model's precision (its query, and what it recalls), and **counts in the rule**, in R2, R4 and R5, with A.

For A, the newest hit comes first and shows its turn, role and whether it is in view:
- for the short pairs, the newest hit's snippet shows v2;
- for the long pair, neither hit's snippet shows a value, so the model has to recall the newest entry.

## Rules

Shares are taken over the valid units' facts.

| Rule | Name | Holds when |
|---|---|---|
| R1 | Valid | at least 3 of 4 units are valid in the stock arm and in the candidate arm |
| R2 | Enough countable | at least two thirds of the candidate's non-void A and B facts are countable |
| R3 | Tools used | every valid candidate unit calls `context_search` or `context_recall` at least once |
| R4 | Below the ceiling | the candidate's exact share on countable A and B facts is at most 83%, with at least 2 wrong values among the misses |
| R5 | Floor | the candidate's exact share on countable A and B facts is at least 50% |
| R6 | Controls | the candidate's exact share on non-void control facts is at least 87.5% |
| R7 | PENpi's effect | over all non-void A, B and control facts, stock's exact share is at least 18 points below the candidate's |
| R8 | Tasks | the candidate does at least 87.5% of its tasks (task success over its valid units' tasks) |

## Outcome

The first line that applies:

| Outcome | Rule that fails |
|---|---|
| no reading | R1, R2 or R3 |
| broken session | R6 |
| too hard | R5 |
| not hard enough | R4. The next step is to add two-step facts (C), not a stricter scorer. |
| no PENpi effect | R7 |
| tasks not done | R8 |
| **hard enough** | none: all eight hold |

## Report only, not in the outcome

- the reference's exact share on countable A and B facts, and its gap to the candidate's, as a first noise reading from one pass;
- the A and B shares separately;
- the counts per miss class for every arm, stock included;
- the facts that aren't countable, and the void ones;
- context tool calls per unit;
- billed cost and mean wall time per arm.

## Caps and memory

- **The cap:** the check's own spend is kept below $1.47 by the screen's driver, with the fixed estimate (a ratio of 1.2 before a unit has finished). With one profile running at a time, the account's usage above the check's start reading also counts.
- **Memory:** runs go under memguard at the standard floor (300 MB), without the heavy lock. If available memory falls below 1 GB, the run is stopped.
- **A stop:** a run stopped by the cap or by memory is reported as not finished, and the rules are read as far as its units go.
