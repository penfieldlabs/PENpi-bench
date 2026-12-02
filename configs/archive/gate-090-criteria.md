# The 0.9.0 gate on DeepSeek: criteria, written before the first paid unit

Written on 2026-11-28 from the 0.9.0 gate proposal (G3) as the owner and the manager decided it: the 0.8.0 gate's shape,
rule and stops, unchanged; two arms, no stock arm; the provider moved to Pearl Research by the owner's decision on the
record ("The provider"); the candidate on the exact path for the gate model ("The counting path"); a report-only arm,
built and pinned, run only on a FAIL's sessions in the review ("The report-only arm"); and the caps from G2b's measured
cache share ("Caps"). It is committed before any paid call. Each of the gate's profiles pins this file's sha256
(`criteria`), and `check` and `run` refuse a profile whose pin does not match. A change needs a new pin, committed
before the first unit it applies to. The result is reported as it falls.

**What the gate is:** the PENpi 0.9.0 release candidate read against the 0.8.0 reference on the same night, model and
sessions, for misses that reproduce. It decides whether 0.9.0 may ship (4.10). It does not measure PENpi's effect
against upstream Pi: there is no stock arm.

## The pins

| What | Pin |
|---|---|
| Model | DeepSeek V4.1 Flash 1017 through OpenRouter, pinned to Pearl Research fp8 (`{"order":["pearl-research/fp8"],"allow_fallbacks":false}`), Pi's minimal thinking sent as reasoning effort low, the instruction sent as `system` (`compat.supportsDeveloperRole: false`) in both arms: `configs/models.openrouter-deepseek-pearl-research-fp8.json`, sha256 `879174713858ba6209ebb506c6b843708f1b4a4ab73b1481382ba42d35af01a3`. Its listed prices are $0.05 in, $0.30 out and $0.003 cache read a million; the driver reads the endpoint list before the first paid call and refuses to start if they differ |
| Arms | `configs/arms-release-gate-070.json`, sha256 `fadb33705fa7e6b91b6efca37a705bf60decc5aadb22f1dccaa6a699906972ca` (cache warming off in every arm; Pi's retry setting, 8 retries, 2 s base, 30 s cap, in every arm), arms `candidate` and `reference` |
| Candidate | the PENpi 0.9.0 release candidate, `a92e0ed52bdd4d7649a495896dbcb9415cd57b73` (`feat/tokenizers`, the release commit; upstream Pi v1.6.0); its engine's sha256 `eb8936a444ee1b416c5de9cb3f553253d50fc6ed3f56203349c3e482b6720435` (`snapshot-engine.ts` on `.pi/extensions/penpi/engine/index.ts`) |
| Reference | PENpi 0.8.0, `f8c2cc59963fb7952fb55eb5e3ee7b669d1e8645` (the 0.8.0 gate's candidate, which passed it; upstream Pi v1.5.1) |
| The candidate's tokenizer file | DeepSeek V4.1 Flash's `tokenizer.json`, sha256 `c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b`, 6,367,257 bytes (the engine table's `ds-v41flash`), pinned in each gate profile's `tokenizerFiles` for the candidate and placed from `--tokenizer-dir` ("The counting path") |
| Task set v2 | `taskset/taskset-v2.json`, 30 sessions, sha256 `248c8f09c455d2ccf2c9664017bdfb7214c284459de1e668862e3e9ccf4afb24` |
| Task set v3-hard | `taskset/taskset-v3-hard.json`, 4 sessions, sha256 `d46cc29afb964175a8a66cb1c3e3ae2d4e2c8095b29fe671d9c5edcf3c589022` |
| Task set v3-twostep-r2 | `taskset/taskset-v3-twostep-r2.json`, 4 sessions, sha256 `c29c4d58f0274b36db8d4a04b463706a5b04051ded8c5e00376ca3e294b3913e` |
| Decision file | `configs/decision-gate-090.json`, sha256 `0345abe8f83da95d64485dd55a921ce49d415d1b3f3c83ea09401781f973a34e`: the 0.8.0 gate's rules unchanged (version 4, amendment 1's readings, timeouts by cause, arm failures symmetric), with its own notes; each run's summary reads REPORTED ONLY |
| Profiles | `configs/profiles/gate-090-v2.json`, `gate-090-v3-hard.json`, `gate-090-v3-twostep-r2.json` (reruns `"subset"`); the report-only arm's `gate-090-report-only-v2.json`, `-v3-hard.json`, `-v3-twostep-r2.json` |
| The reading | `src/gate080.ts`, sha256 `2a8c6e55878b81a3d6d504ac0d004c9dde8bccbc33e302c0d5408ab284fad269`, called with `--decision configs/decision-gate-090.json --counting-path exact` |
| The driver | `scripts/gate-090.mjs`, sha256 `b8b40d5d87518f2bcfa3ee3abcf9004b561ed4e42437894d06f1e36e91a93e40`, recorded again in the run's start record and status |
| The report-only arm | `configs/arms-gate-090-report-only.json`, sha256 `e3b32b2bf7252f9b345570e5f58480c6a981143c443bd259fc73fe0d895d7aef`, arm `report-only`: the upstream PR's head `0e38a2de9062487c8c4fc1618f89107492b96e9f`, PENpi 0.8.0's engine on upstream Pi v1.6.0 ("The report-only arm") |

Every build comes from `node src/cli.ts build` of a gate profile's commits, and each unit checks its build's tree
against the build record. Units run isolated (docs/isolation.md): the session-file hole is closed, and the isolation
audit counts a read of the unit's own environment as no leak (bench `15a9784045fb`).

## The provider

**The pre-registered screen (G2b) read FAIL on its bar 2 alone, by one unit:** v3-hard s01 took 10.7 minutes on Pearl
against 6.2 on Morph, 1.75 times, where the bar is 1.5 times per unit. Pre-registered, that kept the gate on Morph.
**The owner moved the gate to Pearl,** over that bar, after the data, on this record:
1. Pearl's 8 units took 61.9 minutes against Morph's 67.2 for the same units (0.92 times), and wrote 135 output tokens
   a wall second against Morph's 141.
2. s01 was slow because the model reasoned more (77,625 reasoning tokens on Pearl against 6,659 on Morph), not because
   Pearl served it slowly. Other units went the other way: v2 s24 reasoned 10,531 tokens on Pearl against 143,613.
3. The per-unit bar fails Morph against itself: on the 0.8.0 night, Morph's two arms, a build apart on the same
   sessions, differed by more than 1.5 times on 15 of 38 sessions, s01 by 2.10 times.
4. Every other bar held: cache 88.6% against 84%; 0 of 315 steps on a model-call error; 0 of 800 requests failed, with
   no 429s; all 8 units valid; 800 of 800 generations found, all served by Pearl.
5. Pearl's answer record: G2b's 8 reference units, 76 of 76 facts exact and 16 of 16 tasks done and compliant; the check
   on Pearl before this gate (3 units of the release candidate's engine), PASS on all its items.

**What the override costs:** the gate's noise model rests on Morph nights, and Pearl has one 8-unit screen and a 3-unit
check behind it. The rule's reruns still decide every miss, and a provider-caused difference shows as reference drift
or as misses in both arms, not as a candidate FAIL. It is an override of a pre-registered bar after the data, made by
the owner, and it is reported with the result.

## The counting path

The candidate counts on the gate model's own tokenizer (the exact path). Every unit runs offline (`PI_OFFLINE=1`) in
its sandbox, so the file is placed beforehand:
- **The file:** each gate profile pins it in `tokenizerFiles` for the candidate arm. `--tokenizer-dir` names the folder
  of verified files. Unit setup copies the file into the candidate's agent folder, checked by size and sha256 before
  and after, and runs the candidate with `PENPI_TOKENIZER=local`. A missing or wrong file refuses the unit.
- **Before the pin** (`scripts/gate-prepin.mjs`, recorded with the pin): the start check loads the file in the
  sandbox, offline, through the candidate's own classifier, table and loader, and fails without the file; and the
  candidate's mock units (the gate's mock twins, whose mock model carries the gate model's name) count on the exact path.
- **In every unit:** the engine logs its counting line (`telemetry {"k":"counting","path":...}`). A candidate unit
  whose line is not `"path":"exact"` with entry `ds-v41flash`, or that has none, ran on the wrong path: a bench fault.
  The reading (`--counting-path exact`) leaves its session out and reads REPEAT RUN, never a candidate-only trigger; a
  rerun or retry unit on the wrong path is not read.
- **The early stop:** the driver checks each finished candidate unit. The first one not on the exact path stops the
  running part, nothing more starts, and `early-stop.json` names it: REPEAT RUN (a part not finished).

The reference counts on the estimate, as 0.8.0 ships it.

## 4.1 Three sets, each with its own baseline

A **substantive miss** is a wrong value or unknown, by v2's strict scorer. A format miss (the normalized reading right,
exact wrong) or a wrapped answer (the expected value a whole token in the answer line) is reported, not substantive. For
the v3 sets the miss class is `src/hard-facts.ts`'s (stale, wrong file, wrong hop, wrong occurrence, unknown and other are
substantive). A probe a decision rule scored as a miss is substantive whatever its answer says: every fact probe of a unit
rule A keeps as an arm failure ("arm failure"), and a probe that timed out and that timeouts by cause kept as a miss
("timed out"). Such probes keep their answer, so without this a right answer would read as wrapped.

| Set | Per arm | What it holds |
|---|---|---|
| **retrieval facts** | at most 176 | v2's file and tool-output facts (120), v3-hard's 32, v3-twostep-r2's C facts and controls (at most 24): every fact that is not void |
| **user-stated facts** | 180 | v2's exact strings and constraints |
| **tasks and compliance** | 76 tasks, 60 read for compliance | every task's success; v2's tasks' compliance, by the module reading |
| **N, the n-th of six** | 8 | v3-twostep-r2's N facts: a report line, outside the sets, the count line and the rule |

Void facts (v3 sets) are not scored. The sets are read apart: a miss reproduces only within its own set.

## 4.2 Tasks and compliance

A failed task, or a v2 task that is not compliant by the module reading, is a substantive miss in the tasks set. On a
rerun it counts again only on the same task and the same reading (t1's success, t1's compliance, t2's success or t2's
compliance), as a first-pass miss of either arm named it. A fact set's facts go through one path, so any fact of the set
counts again; a session's two tasks are different jobs judged by different rules, and the tasks set has the thinnest
baseline, so counting any task would make it the largest source of false alarms. The checker reading is reported, not
gated.

## 4.3 The paired reproduction rule

1. **Trigger.** Any substantive miss in the first pass, in either arm, in any set, triggers its session. So does a unit
   invalid in the candidate only (4.5).
2. **Rerun.** A triggered session is rerun once in both arms, with the same builds, model and profile (`--sessions`). A
   rerun is never rerun.
3. **Each rerun session is read on the sets that missed** (option (c)):
   - **fail:** the candidate misses again in the same set (any fact of a fact set; the same task and reading in the
     tasks set), and the reference doesn't;
   - **no reading:** both arms miss again in that set;
   - **pass:** the candidate doesn't miss again in that set, whatever the reference did. The first-pass miss is reported.
4. A session that fails in one set fails; otherwise it reads no reading if one set does; otherwise it passes.

**How many:** at most 6 sessions. Up to 6 triggered: all, in session order (v2, v3-hard, v3-twostep-r2; then the session
id). More than 6: the 6 with the most candidate first-pass misses over all sets (an invalid candidate-only unit counts
one), ties to the v3 sets first and then session order. The others are reported and not read. How many sessions the
reference triggered is a report line.

**The count line.** If the candidate's first-pass substantive misses, over all three sets, are 4 or more above the
reference's, the run is REPEAT RUN, not PASS. An invalid candidate-only unit counts one miss. A FAIL stands over it.

## 4.4 The pinned list each miss is read against

`src/gate080.ts` writes it for every first-pass substantive miss of either arm, from the first-pass unit alone, in the
reading of the first pass (`reading-first.md`), which the driver writes before any rerun starts:
1. the context tool calls in the unit (search, recall, notes), and in the probe (none, search only, recall only, both);
2. the tool results before the probe holding the value, and each search of the probe: matches, hits shown, whether the
   entry holding the value was among them, and "more not shown";
3. whether a search reply in the probe showed the value;
4. whether the model recalled the entry holding the value;
5. model-call errors in the probe, and the unit's warnings;
6. the miss class;
7. how many tool results before the probes hold the value (more than one: it is also elsewhere, such as filler output),
   and the probe's isolation record: its attempts on hidden paths and its value-check flags;
8. for v3 facts, the unit's own record of the fact (countable, in view, searches, runs, the step-2 entry);
9. for tasks, the task and reading, the rules broken by the module reading, and the unit's pin record (requests that
   carried the pinned messages, of all requests). Whether the pinned rules were in that task's own request is not
   recorded per request by the bench; the unit's pin record stands for it.

The list explains a miss. It does not change the verdict, except through unit validity.

## 4.5 Unit validity

- **Invalid:** what the harness marks invalid (builds and pins, the provider pin, the bench's timeout rules after
  timeouts by cause, an authentication or authorization error, a plant or replant step that ended without a usable
  response on a model-call error that was not a bench timeout; planted messages still in the raw window at the probes,
  or a check of it that recorded nothing; a builtin engine with no cut entries in its session file); a run without
  `isolation.mode = bwrap` and the tool shell's template recorded; a leak (any tool result holding raw session or store content, an earlier step's output log
  read back, an attempt on a hidden path that returns content, session-format content left in HOME or the unit's
  scratch folder, a value-check flag read as a leak). An attempt that fails is recorded on its probe and leaves the unit
  valid.
- **A leak** makes the run REPEAT RUN. It is never a candidate-only trigger: a session with a leaking unit is left out
  of the first pass, and a rerun session with one has no reading. Leaks are collected from every unit of the first pass,
  the reruns and the retries, read or not. A unit invalid by a leak is never retried, and while a leak stands the
  driver starts no rerun and no retry: they would run on a bench whose isolation failed. If review finds the cause in
  the candidate's build, it is a FAIL. No rerun of the gate starts until the cause is found, the fix is in, and a mock
  peek on the fixed bench passes.
- **A unit invalid in the candidate only** (the reference valid on the same session, and not by a leak or an
  authentication failure) is a trigger. On the rerun: the candidate's unit invalid again with the reference's valid is a
  fail; both invalid is no reading; a valid candidate unit is then read on every set, and since that trigger has no
  first-pass miss to match, any miss counts again there, a task miss on either task and reading included (4.3).
  The reference's valid unit in such a session is read as anywhere: its first-pass misses count on the count line, in
  drift and in the per-miss list.
- **An authentication failure** (401 or 403) is never a trigger: the session is left out.
- **A planned unit with no result** (not run, or stopped) leaves its session out, and the run is not finished: REPEAT
  RUN (4.9).
- **Left out:** a session whose reference unit is invalid, or whose units are both invalid. More than 3 of v2's 30, or
  more than 1 of a v3 set's 4, left out: that set is not evaluated, and the run is REPEAT RUN unless it fails.
- **An invalid rerun unit** (invalid as the reading counts it, after the decision file's rules; other than a unit
  invalid by a leak, and the candidate's in a session its own invalid unit triggered) is retried once, to get a valid
  unit, never for a new reading. Still invalid, the session reads no reading.
- A unit that makes no context tool call is valid.

## Model calls that keep failing, and time limits

A failed request bills nothing, so no cap stops a run whose model calls fail or hang. The stops:
- **In the harness** (`src/modelerrors.ts`, `FailingCalls`): a unit ends, invalid ("model calls failing"), once 3 steps
  in a row ended badly, or once no request has succeeded for 10 minutes.
  - A step that the bench did not time out **ended badly** when its last response ended on an error or an abort (after
    Pi's retries), or when it made no request at all, even if an earlier response in it was good. A step the bench
    timed out ended badly when none of its responses was good: a provider that stops answering times out every step,
    and such a unit ends after 3 of them (about 45 minutes at the 15-minute timeout).
  - Any other step **resets the row**: one whose last response ended well, and a timed-out step with a good response (a
    probe cut off while generating).
  - **The 10-minute clock** restarts at the end of any step with a good response and of any timed-out step, as it was
    still running.
  - **On the record:** replayed over every stored step of the DeepSeek and GLM gate runs and the v3 checks (201 units,
    8,900 steps), the stop ends no unit. No stored step made no request, timed out, or ended on an error or an abort.
- **The unit limit** (`src/unit.ts`): a unit still running at the end of a step 60 minutes after its first step started
  ends, invalid ("unit over its time limit"). The longest stored unit of the gate's sets took 18.4 minutes, so the limit
  is 3.3 times it. A hung step can take a unit to about 75 minutes before it ends. The limit is fixed for a paid run (a
  mock run may set `BENCH_UNIT_MAX_MIN`, which a paid run refuses). A candidate unit over the limit with the reference's
  valid is a candidate-only invalid unit (4.5): over the limit again on its rerun, with the reference's valid, it reads
  FAIL.
- Both are then read as any invalid unit (4.5).
- **In the driver:**
  - **the stall:** a part with a run going that has added no spend for 45 minutes is stopped, "not finished, stalled". It
    reads spend alone: units that end invalid one after another on failing calls add none. A good run adds spend with
    every good response (the longest gap between good responses in the 72 stored DeepSeek units of the PENpi arms on the
    gate's sets is 2.7 minutes);
  - **the part's wall limit:** the first pass 12 hours, the reruns 4, the retries 2, about two and a half times their
    estimates. Past it the part is stopped, "not finished, over its time";
  - **a run that ends with an error:** a run that ends on its own with an exit code other than 0 (a refusal, a harness
    error, memguard's stop) ends the part, not finished. A run that finishes with invalid units exits 0;
  - each makes the run REPEAT RUN.

## 4.6 The testability line (gating)

In place of the sanity rule that went with stock: per arm, the exact retrieval facts answered with no context tool call
(`context_search`, `context_recall` or `context_notes`) in the probe, on the first pass's kept sessions. More than 8 of
an arm's (at most) 176 makes the run REPEAT RUN: a night on which the facts can be had without the engine can't test it.
On the record the PENpi arms answered 2 of 318 retrieval facts with no context tool call (the 0.7.0 DeepSeek run's
candidate s08 f09 and reference s24 f09; none in the v3-hard, v3-twostep and r2b checks), and stock 69 of 166 exactly
with none. With nothing wrong, in either arm, the line trips about 0.01% of the time at the record's central rate,
(2 + 1) / (318 + 2), under 0.01% at the observed rate, and about 1.7% at the rate's one-sided 95% upper bound (1.97%; the
gate's other bounds are one-sided 95% too). Per arm, it trips on a night where 3% of retrieval facts can be had without
the engine about 8.5% of the time, at 5% about 52%, and at 10% 99.3%; a stock-like night (69 of 166, 42%) always. The
bar is 8, not 5 (review's figures): the line stands in for the sanity rule, whose case is gross, and at a few percent
of facts had without the engine the paired rule still reads the rest; at 5 the line would add 25 points of no PASS at
the bound. The line is printed with the verdict.

## 4.7 The ship gate's lines

Per task set: 0 compaction events and 0 summarization requests in every candidate unit of the first pass, the reruns
and the retries, valid or not (Pi's compaction events, the session file and the billing proxy); no request carrying a
summarization prompt, and request bodies scanned in every such unit; thrash under its bound in the first pass's valid
candidate units (mean tokens retrieved per fact probe at most 10% of the planning window, 20,000 tokens; mean
retrieval-caused cuts per probe at most 0.25). Any of these failing is a FAIL. With no valid candidate unit in a set's
first pass, thrash can't be measured, and the run is REPEAT RUN.

## 4.8 The floor and REFERENCE DRIFT

**The fixed floor,** on the sessions kept in both arms, read per set: retrieval facts (exact, at most 176), user-stated
facts (exact, 180) and t1 compliance (module, 30). Where the reference is at its ceiling (at most 1 fact not exact; at
most 1 t1 task not compliant) the floor is **not evaluated**, and the paired rule decides; "not evaluated" here is not a
REPEAT RUN. Where it is below its ceiling, the candidate's share must be at most 3 fact points, or 5 t1 compliance
points, below the reference's, or the run FAILS.

**REFERENCE DRIFT,** a fixed test on the reference's first pass on v2 (the set the same build read as the 0.8.0 gate's
candidate: 300 of 300 facts, 30 of 30 t1 compliant; the night now also differs in its provider, Morph then and Pearl
now, and in the instruction role, `developer` then and `system` now, so a trip names those causes as well as the night): it trips when the reference has more than 3 substantive
misses on v2's facts, or more than 1 v2 t1 task not compliant. With option (a), a trip makes the run REPEAT RUN only when
a reference miss behind it reproduces on its rerun: one of the reference's v2 sessions with a first-pass miss, rerun,
where the reference misses again in a set it missed in. A trip with none reproduced, or none rerun, is reported.

**Not checked, with no stock arm:** the sanity rule (stock clearly below the candidate; the testability line, 4.6,
stands in for it) and NOISY BASELINE (stock's recall against its earlier run, and its compaction summaries). See "What
the gate does not check".

## 4.9 The order of the verdict

1. **FAIL:** a rerun session that fails (4.3, 4.5); a ship gate line (4.7); the floor where it is evaluated (4.8); a leak
   whose cause review finds in the candidate's build (4.5).
2. **REPEAT RUN:** a leak (4.5); a set not evaluated (4.5); a rerun session with no reading (4.3, 4.5); the count line
   (4.3); the testability line (4.6); REFERENCE DRIFT tripped and reproduced (4.8); thrash not measurable (4.7); a part
   not finished (a cap, memory, the key's usage unreadable, stalled, over its time, or a run that ended with an error);
   a run not finished (a planned unit with no result, a run with fewer sessions than its task set, or a run folder with
   no `run.json`); the reruns not started because a leak stands (4.5); a candidate unit not on the exact path (the early stop, or
   the reading; "The counting path").
3. **PASS:** otherwise.

With every verdict the reading prints the testability line, every first-pass miss with its pinned list, the reported
misses, the count of reference triggers, N's report line, every leak, and for each missed probe its attempts on hidden
paths and its value-check flags.

## 4.10 What follows each verdict

The owner's rule.
1. **PASS:** the release may ship. The reading goes with it.
2. **REPEAT RUN or FAIL:** a review comes first, before any rerun. Review reads each miss against its pinned list. A
   reason counts only if it is shown in the record, not argued: provider or model-call errors in the logs, a changed
   model or provider, a crashed or invalid session, a leak, a fault in the bench or task set, a cause in upstream Pi
   v1.6.0 (the candidate is the only verdict arm on it, so a fault of v1.6.0 on this provider reads as the candidate's;
   the report-only arm shows which, when the review runs it), a cause in the candidate's code. "It looks like chance" is not a reason. The review costs $0.
3. **A reason in PENpi:** fix it, then a new gate run. **A reason in the test** (bench, task set, provider or model):
   fix it, then rerun; a leak's rerun waits for the cause, the fix and a passing mock peek. **No reason found:** rerun
   once.
4. **After that rerun:** REPEAT RUN or FAIL again with no reason found means the release doesn't ship, and the cause is
   looked for further. If its review finds a reason, it goes back through step 3.
5. **Two count-line trips in a row,** on two runs of the same candidate, are a FAIL.
6. **No release ships without a PASS.**

## Caps

- **The first pass:** $8.50. Estimated $6.71: the 0.8.0 gate run's token counts (605.1M prompt and 5.51M output tokens,
  every unit's `totals.usage`; priced at Morph's prices they give that run's billed $8.198 exactly) at Pearl's listed
  prices and G2b's measured cache share of 88.6%, times 1.2, rounded up to the next 50 cents.
- **The reruns and retries together:** $2.00: 6 sessions at about $1.55 at that share (v2 about $0.16 a session, both
  units; v3-hard about $0.23; v3-twostep-r2 about $0.27), times 1.2, rounded up.
- **The stop rule** (the driver): a part's spend is the larger of the gate key's own usage above the part's start
  reading (`GET /api/v1/key`) and its finished units' billed cost plus the running units' estimate (Pi's computed cost so
  far times the largest billed/computed ratio of a finished unit, 1.2 before one has finished), kept below its cap less
  3 cents. A part that reaches its cap is stopped, nothing more starts, and the run is REPEAT RUN (not finished).
- **Nothing else may use the gate's key during the run,** and the gate runs alone. The spend is read from `/api/v1/key`
  alone; `/api/v1/credits` is read only for the start check of credit left (both caps), so its outage mid-part counts for
  nothing. The key's usage unread 40 polls in a row (10 minutes) stops the part; the billed total plus the estimate still
  bounds the spend meanwhile.
- **Memory:** runs go under memguard at the standard floor (300 MB). Below 1 GB available the running part is stopped;
  a part starts only above 1.5 GB.
- **The driver's own refusals:** a paid run needs `--bench <commit>` (at least 12 hex characters) on a clean tree, each
  profile pinning its build's commit, the tokenizer file in `--tokenizer-dir` hashing to its pin, the endpoint's listed
  price equal to the models file's, credit left for both caps, every profile passing `cli.ts check`, and every request
  body each build's Pi builds carrying the pin with the instruction as `system`. It refuses `--cap-run`, `--cap-reruns`,
  `--stall-min` and `--part-max-min`, which are for the mock only. `--dry` runs all of these and stops before the first
  paid call.
- **0.9.0 at the caps:** with $1.19 spent on the checks before this gate (the screens and the check on Pearl), about
  $11.70, within the release's $12.

## The report-only arm

**What it is:** PENpi 0.8.0's engine on upstream Pi v1.6.0, the upstream PR's head `0e38a2de9`, configured exactly as
the candidate (`configs/arms-gate-090-report-only.json`), built and pinned before the gate for $0.

**When it runs:** only after a FAIL, on the review's call (4.10), on the sessions of the reproduced candidate misses,
one unit a session (`scripts/gate-090.mjs --report-only <set>=<sessions>`), under its own cap of $1.00 (at most 6
sessions, about $0.80 at G2b's cache share), outside the gate's two caps.

**How it reads:** never in the verdict. For each reproduced candidate miss it shows whether this arm misses it too (a
cause in upstream v1.6.0) or not (a cause in PENpi's 0.9.0 changes); the review uses that as a reason shown in the
record (4.10). It can't see a first-pass fault of v1.6.0 that triggers but doesn't reproduce: that passes anyway.

## The false alarms

The rule is the 0.8.0 gate's, for exactly this shape (one candidate arm against one reference, the 6-session limit),
so **0.8.0's figures carry over and stay pinned**: misses drawn at random at a per-item rate, the same in both arms when
nothing regressed, from the stored DeepSeek misses before 0.8.0 (0 substantive in 294 retrieval facts, 360 user-stated
facts, 136 tasks and 120 compliance readings).

**Updated with the 0.8.0 night, printed beside them, not pinned:** the night's first pass adds 349 retrieval facts, 360
user-stated facts, 152 tasks and 120 compliance readings, none substantively missed.

| baselines | rates (retrieval, user-stated, tasks, compliance) | false FAIL | no PASS with (a) and (c) | sessions rerun | rerun cost at Pearl |
|---|---|---|---|---|---|
| **pinned** (before 0.8.0), central | 0.338%, 0.276%, 0.725%, 0.820% | 4.8% | 9.0% | 3.88 | $0.67 |
| **pinned** (before 0.8.0), bounds | 1.014%, 0.829%, 2.179%, 2.466% | 22.5% | 37.1% | 5.97 | $1.06 |
| updated (with the 0.8.0 night), central | 0.155%, 0.139%, 0.345%, 0.413% | 1.2% | 2.1% | 2.01 | $0.35 |
| updated (with the 0.8.0 night), bounds | 0.465%, 0.415%, 1.035%, 1.240% | 9.0% | 16.5% | 4.99 | $0.87 |

From 200,000 simulated gates per row (`sim-section5.py`, the 0.8.0 rule as pinned, with these baselines). The pinned rows reproduce 0.8.0's figures (about 22% and 4.8% false FAIL, 37% and 9.0% no PASS); the rerun cost is at Pearl's price.

The sets' rates are their one-sided 95% upper bounds for 0 in n ("bounds") and (0 + 1) / (n + 2) ("central").
Pearl's own record (G2b: 76 facts and 16 tasks, all right) is too small to move a bound.

## Report only, not in the verdict

- N's line per arm, with every N miss and its record;
- the reported misses (format, wrapped);
- the count of reference triggers, and the triggered sessions not read;
- the marginal-pair record per engine unit (the run summaries' section): both arms log marginal samples
  (0.8.0 and the candidate);
- probes with no context tool call, context tool calls per unit, billed cost and wall time per run (the run summaries);
- the candidate's counting line per unit, and its "exact growth not judged" lines;
- the report-only arm's units, when the review runs it ("The report-only arm").

## What the gate does not check

- **That the night can test PENpi, against stock:** with no stock arm there is no sanity rule. The testability line
  (4.6) watches the PENpi arms instead: it sees facts answered without the engine's tools, not facts the model could
  have answered without PENpi in some other way.
- **NOISY BASELINE:** a change in the model, the provider or the night is seen only through the reference (REFERENCE
  DRIFT), not through stock's recall or its compaction summaries.
- **PENpi's effect against upstream Pi v1.6.0:** not measured.
- **The fallback path's answers:** the candidate runs the exact path. The fallback path, which Claude, Gemini, Grok and
  offline users get and which 0.9.0 changes, is checked by E2's fallback-forced mode for detection, not for answers,
  retrieval or compliance.
- **Tuning to the 38 fixed sessions:** every gate since 0.7.0 has run the same ones; the fresh slice is for 0.10.0.
- **On a FAIL without the report-only run:** whether its cause is upstream v1.6.0 or PENpi.
- The 0.8.0 proposal's section 5 gives what the rule can and can't catch; none of its figures used stock.
