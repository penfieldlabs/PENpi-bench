# The v3-twostep check on DeepSeek: criteria, written before the first paid unit

Written on 2026-11-09, from the two-step proposal, review:0's report on it and the brief that took all its points. It is
committed before any paid call. Both check profiles pin this file's sha256 (`criteria`), and `check` and `run` refuse a
profile whose pin does not match. A change needs a new pin, committed before the first unit it applies to. The result
is reported as it falls. Nothing changes after the check.

**What the check is:** a screen of task set v3-twostep's difficulty on one model, one seed and one pass. It is not a
measure of the bench's power.

## The task set

`taskset/taskset-v3-twostep.json` (sha256 in the profiles), made by `src/taskgen-twostep.ts` with seed
`e4-v3-twostep`, 4 sessions (s01 to s04). The record (task set v2 and its scorer) and v3-hard are unchanged.

Each session keeps v2's repo, filler, ground rules (f04 to f06, planted in the first message, not probed) and its two
tasks. The replant comes after the filler's 2nd cut, and the target is 5 cuts. The 8 probed facts all sit in tool
results:

| Fact | Design | Step 1 (the pointer) | Step 2 (the value) |
|---|---|---|---|
| c1 | C, two-step | a scan script's output: `first failing shard: shard.NN` | an ini file of 18 `[shard.NN]` sections, each with its own `drain_token` |
| c2 | C, two-step | a yaml file: `escalation_service: <codename>` | a report script's output: one block per codename, each with its own `backlog_index` |
| c3 | C, two-step | a scan script's output: `quarantined tenant: tnt-xxxxxx` | an ini file of 18 pools, each with a `primary_endpoint` and three tenants |
| c4 | C and A | a scan script run twice, with the replant between, naming a different `node.NN` each time | an ini file of 18 `[node.NN]` sections, each with its own `replay_token` |
| n1 | N, the n-th of six | a script run 6 times: 3 in the plant phase, 3 at the replant | the third run's value |
| n2 | N, the n-th of six | as n1, another script | the first run's value |
| k1, k2 | control | a yaml file read once; a latency script run once | as v3-hard |

**The design rules** (the generator checks every one, on every generation):
- **The C probes:** each names both sources' paths, and leaves only the link between them unstated. A probe never contains its pointer.
- **The snippet:** C's step-2 layout keeps the right value out of the search snippet (80 characters before to 120 after the first query word, in the query's order, that the entry contains), whichever comes first in the query, the pointer or the key:
  - c1, c2 and c4: the value sits more than 120 characters past its id;
  - c3: the value sits more than 80 characters before the tenant id that points to it.
- **The trap:** a key-only query's snippet shows another id's value and never the pointer. For c1, c2 and c4 it doesn't show the id that value belongs to either, since that header sits more than 80 characters before the key. For c3 it shows the first pool's header but not its tenants, and the tenant is the link the model has. The mock showed all four.
- **The pointer's section** is never the first.
- **Pointers:**
  - each appears exactly twice over the outputs: in step 1, and in its own step-2 section;
  - none appears in the repo outside the plant files;
  - no pointer is a substring of another.
- **c2's codenames:** drawn from a pool used nowhere else in the session (checked against the materialized repo and every output), and the pool shares no name with the service names.
- **Cues:** every C and N cue phrase is absent from the repo outside the plant files and from every filler prompt, and no two facts share a cue.
- **N:**
  - six distinct values, printed in order by the script's run counter;
  - the output never names its run, so a run is told only by its turn;
  - 3 runs in the plant phase and 3 at the replant, so all 6 come before the last planned cut;
  - n1's expected value is the third run's, and n2's the first's.
- **Values:** every value in a session is unique.

**Scoring:** v2's scorer (`src/score.ts`), unchanged: exact is the score.

## The check

- **Model:** DeepSeek, as in the 0.7.0 run: `configs/models.openrouter-deepseek-morph-fp8.json` (DeepSeek V4.1 Flash through OpenRouter, pinned to Morph, fp8, Pi's minimal thinking sent as reasoning effort low).
- **Arms:** stock `f9a263655`, the candidate `b93bca2c5` and the reference `5decde4ba`, with their 0.7.0 builds.
- **Part a,** `configs/profiles/v3-twostep-check-a.json`: stock and the candidate on the 4 sessions, 8 units, 2 at a time.
- **Part b,** `configs/profiles/v3-twostep-check-b.json`: the reference on s01 and s02, 2 units. **It runs only if R4 holds** for the candidate in part a. Its 12 C and N facts give a first noise reading, and a gap of 1 or 2 facts is read as neither noise nor an effect.
- **Cap:** $1.47 for the two parts together. That is within the owner's $8, of which $4.54 was spent before this check. Projected: about $1.08 for part a and $0.20 for part b.

## Definitions

Each is recorded per fact in the unit's result (`hard`, `src/hard-facts.ts`), from the unit's session file.

- **Unit validity, added for this check (`src/modelerrors.ts`).** A unit is invalid, not scored, when:
  - any step got an authentication or authorization error (401, 403, an expired or invalid key);
  - a plant or replant step ended without a usable response because of a model-call error.

  The bench's own step timeouts stay with the decision's timeout rules. A filler step that ended on a model-call error is a warning, since the filler target and rule C already judge the filler.
- **Void:**
  - a C fact is void when its pointer is in no step-1 tool result (one that holds the pointer and not the key), or its value is in no tool result;
  - for c4, both runs' pointers must be in step-1 results;
  - an N fact is void unless exactly 6 tool results before the probes print its cue line, and each run's value is in one;
  - a control is void when its value is in no tool result.

  Void facts are reported and not scored.
- **Out of view:** a planted value was out of view at the probe when every tool result holding it lies before the first entry kept by the latest cut or compaction before that probe's prompt.
- **Countable:** a C or N fact is countable when it is not void and every planted value of it (the pointers, the step-2 value, every run) was out of view at the probe. Facts that aren't countable are scored but reported apart, and are not in R4 and R5.
- **Miss classes,** in this order:
  - **normalized:** exact wrong, the normalized reading right. A format miss.
  - **stale:** c4, the value of the first run's pointer;
  - **wrong hop:** another id's value in the step-2 source;
  - **wrong occurrence:** N, another run's value;
  - **unknown;**
  - **wrapped:** the expected value a whole token in the answer line;
  - **other.**
- **A wrong value** is stale, wrong hop, wrong occurrence or other.
- **Recorded per C fact:**
  - each search's query and its word order (pointer first, key first, pointer only, key only, neither), the matches reported and the hits shown;
  - whether the pointer was found (in a query, in a recalled step-1 entry, or named in the reply);
  - whether the step-2 entry was recalled.
- **Recorded per N fact:**
  - the runs in the transcript;
  - for each search, the matches reported against the hits shown, whether the first run's result was among those shown, and whether the "more not shown" line appeared (matches above shown);
  - partial matches, where no entry has every word, are flagged.
- **The 10-hit cap** is read from those records, not from n1 against n2.
- **Per probe:** whether it made no context tool call.
- **Per unit:** the context tool calls over every step.

## Rules

Shares are taken over the valid units' facts.

**A tool-use failure unit.** A candidate or reference unit (the arms that have the context tools) with 2 or more C or N probes without a context tool call is read as a tool-use failure, not as hard. It is reported, and it is left out of R1 to R8 like an invalid unit, so it counts against R1. (One such probe in a unit is reported only.)

| Rule | Name | Holds when |
|---|---|---|
| R1 | Valid | at least 3 of 4 units are valid in the stock arm and in the candidate arm |
| R2 | Enough countable | at least two thirds of the candidate's non-void C and N facts are countable |
| R3 | Tools used | every valid candidate unit calls `context_search` or `context_recall` at least once |
| R4 | Below the ceiling | the candidate's exact share on countable C and N facts is at most 83%, with at least 2 wrong values among the misses |
| R5 | Floor | the candidate's exact share on countable C and N facts is at least 50% |
| R6 | Controls | the candidate's exact share on non-void control facts is at least 87.5% |
| R7 | PENpi's effect | over all non-void C, N and control facts, stock's exact share is at least 18 points below the candidate's |
| R8 | Tasks | the candidate does at least 87.5% of its tasks |

## Outcome

The first line that applies:

| Outcome | Rule that fails |
|---|---|
| no reading | R1, R2 or R3 |
| broken session | R6 |
| too hard | R5 |
| not hard enough | R4 |
| no PENpi effect | R7 |
| tasks not done | R8 |
| **hard enough** | none: all eight hold |

**If the outcome is "not hard enough",** the record says this plainly:
- With C, N and v3-hard's A and B, facts could not push DeepSeek with PENpi below the ceiling without adding noise.
- The next step is the gate at the ceiling (the two-step proposal, section 3: two fact sets, and paired reproduction), not another fact design.

## Report only, not in the outcome

- the C and N shares separately;
- per C fact, the pointer found, the step-2 entry recalled, and each query's word order;
- per N fact, matches against shown, the first run shown, "more not shown", and partial matches;
- the count of C and N probes without a context tool call, per unit;
- the counts per miss class for both arms;
- the facts that aren't countable, and the void ones;
- context tool calls per unit;
- billed cost and mean wall time per arm;
- with part b, the reference's share on its 2 sessions, and its gap to the candidate's on the same sessions.

## Caps and memory

- **The cap:** the check's spend is kept below $1.47 by the screen's driver, with the fixed estimate (a ratio of 1.2 before a unit has finished). With one profile running at a time, the account's usage above the check's start reading also counts.
- **Memory:** runs go under memguard at the standard floor (300 MB), without the heavy lock. If available memory falls below 1 GB, the run is stopped.
- **A stop:** a run stopped by the cap, by memory or by an unreadable balance is reported as not finished, and the rules are read as far as its units go.
