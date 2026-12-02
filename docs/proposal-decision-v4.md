# Proposal for decision version 4

**Status: adopted, all seven proposals, in `configs/decision-v4.json` (METHODS.md, "Decision version 4"), with the
external reviewer's notes from the review of fixes-1 (the floor waits for a reference on task set v2; NOISY BASELINE's
consequence pre-registered; stock's too-long case; 401 to 404 infrastructure; the readings' disagreement reported; the
scorer's markdown variants and whole tokens; the provider-name and endpoint flags), and from the review of fixes-2
(the reviewer's choice 3: a partial floor against r2 read under v4, a gate whether or not the flag is raised;
NOISY BASELINE (a) not applicable to a new stock build; flagged reference probes left out; fail closed).** The file
was pinned in the 0.6.0 profile at bench `6bf36ac` and judged the 0.6.0 release gate (2026-11-05: PASS: no sign of
harm (NOISY BASELINE); results/README.md). The text below is the proposal as
written; it judges no run. Version 3 stays the gate of the
r2 run, and every earlier verdict stands as computed. A version 4 would apply only to runs that start after it is
committed and pinned (METHODS.md, "Pre-registration and pins"). Each change below answers a finding of the
external review of the October runs and names it.

## 1. A fixed floor against the last passing candidate (review finding M1)

**The gap.** Every gate but "never summarizes" compares with stock on the same day, and the cross-day check's
threshold is `|Δstock|` plus a margin. When stock has a bad day both loosen. On r2, stock fell 45 facts against its own
Oct 18 level, and the candidate could have lost about 19 points on facts against its own Oct 18 level without a
stop.

**Proposal.** A gate, beside the same-day ones: on the sessions kept in both runs, the candidate's fact recall
(exact) and module-reading compliance at most N points below the last candidate that passed a release gate on the
same task set, model and provider pin. This is not relative to stock.
- Suggested N: 3 points on facts (about 9 facts of 290) and 5 points on compliance (about 3 tasks of 58), the margins the cross-day check already used.
- The reference run is named in the decision file by its run name and summary sha256, so it cannot change after the fact.
- If the provider pin, model or task set changed, the gate is not evaluated and says so.

## 2. A baseline-health rule (review finding M1)

**The gap.** A degraded stock arm makes "not worse than stock" easy, and nothing in the gate notices.

**Proposal.** The run is flagged NOISY BASELINE, and the gate's verdict carries the flag, when either holds:
- stock's fact recall falls more than 10 points below the mean of its earlier gate runs on the same sessions;
- stock's compaction summaries keep fewer than K of the session's planted values in more than M units (suggested K = 5 of 10, M = 3 units).

The second test needs a new measure: for each stock compaction, how many planted values its summary text still holds verbatim. It is computable from the session files.

A NOISY BASELINE run is reported, and the release owner decides whether to repeat it. It does not fail the candidate.

## 3. Rule A, symmetric (review finding M3)

**The gap.** For stock, any compaction that ends with an error is a failure of the arm's context management. For
the candidate, only three engine.log lines are. Any other candidate failure that misses the filler target drops the
pair as "filler ran short", which leans against stock.

**Proposal.** For the candidate, any engine error that leaves the request without a window counts:
- an unrecovered overflow;
- a refused run;
- a failed cut;
- any `context_with_system` or planner error;
- and any request the engine let through that the provider refused as too long.

A unit that misses its target with no failure of either kind stays "filler ran short", as now.

## 4. A client-side 4xx is an arm failure (review minor 2)

**The gap.** A probe that ends in a 4xx "invalid request" counts as a provider error, so the pair is dropped. On r2
stock s01 got a 400 on every request after Pi stored a tool call with an empty id. That is the arm's own state, not
the provider's.

**Proposal.** A probe whose final error is a 4xx other than 408 and 429 is an arm failure in either arm:
- the unit stays valid;
- the probe scores a miss or a failure;
- the summary names the error.

401 and 403 (key or account problems) stay infrastructure.

## 5. Compliance only where the task did something (review minor 3)

**The gap.** A rule with no file to apply to is "n/a" and does not count against a task. So a task that added no
file, or (in the module reading) whose module was not found, counts as compliant.

**Proposal.** In both readings, a task whose module was not found counts as **not compliant**, and the summary
gives the count. A task that added files but none a rule applies to keeps "n/a" for that rule.

## 6. A stricter scorer (review minor 10)

**The gap.**
- Without an `ANSWER:` line, any reply containing the value counts as exact.
- The `ANSWER` pattern is case-insensitive with an optional colon, so "Answering ..." can be read as the answer line.

**Proposal.**
- An exact match requires an `ANSWER:` line, with the colon.
- A reply without one scores "no answer", and both readings report how many there were.
- The normalized reading keeps its fallback, reported, not gated.

## 7. Two readings named in the gate (review minors 4 and 11)

- **The provider pin:** a unit with more than 10% of its generations not returned by OpenRouter (never checked) is flagged, beside the off-pin rule.
- **The headline:** exact match stays the gated fact metric. The summary's headline line gives the normalized figure beside it, and the session-level interval beside Newcombe's.

## What would not change

- The six gates' thresholds.
- Pair exclusions and REPEAT RUN.
- Timeouts by cause.
- The content check.
- The guard.
- The same-day design.
