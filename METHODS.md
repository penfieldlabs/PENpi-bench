# Methods

PENpi-bench asks one question: **when a long session pushes earlier content out of a coding agent's context
window, does the agent still know what it was told and what it saw, and does it still follow the rules it was
given?** It compares two agent builds session by session, on the same scripted sessions, the same model and the same
provider, in one run: **stock**, upstream Pi with its built-in compaction, and the **candidate**, a PENpi release
candidate with its built-in context engine on its shipping defaults (the harness sets no engine option). For
prototype work an engine file can instead be loaded into the stock build (`--engine`).

**What it measures: the context engine, with PENpi memory off.** The candidate's engine is loaded from its own
checkout with `-e .pi/extensions/penpi/engine-only.ts`: the engine without Penfield memory or MCP. `--no-extensions`
stays on, so nothing else loads. Memory is off because it stores facts outside the session: a fact planted in one
unit could then reach another session or the other arm, units would no longer be independent, and a correct answer
after a cut could come from memory rather than from what the engine kept or brought back. The question here is what
survives a context event *within one session*; memory across sessions is a different feature and needs a different
benchmark. Each candidate unit sets `PENPI_ENGINE_LOG=<unit dir>/engine.log`: the engine writes its log and one JSON
line per request there, and sends the same JSON to the harness as status `context-engine.telemetry` (read like the
prototype wrapper's telemetry). Cuts are counted from the engine's session entries (custom type `context-engine`,
kind `cut`), as in prototype mode.

**Engine identity.** The build's commit pins the engine. Each candidate unit also records two hashes:

- the entry file's SHA-256 (`engine.sha256Before`; the summary's "engine entry file sha256" column), which is engine-only.ts
  alone, not the modules it imports;
- a hash of the whole `.pi/extensions/penpi` tree it loads from (`engine.tree`; node_modules excluded), at the unit's
  start and end. The unit is invalid if the tree changed during it.

Each unit also records its agent checkout's uncommitted changes at its start (`pi.changes`: tracked, and untracked
apart), as run.json records `benchUncommittedChanges` for the bench repository. Runs before these were recorded show
"not recorded"; their provenance is the commit, which every unit records.

Everything is scored automatically from files and replies. No model judges another model.

## The task set (`taskset/taskset.json`)

30 sessions, generated deterministically from the seed `e4-v1` by `src/taskgen.ts` (sha256
`1238d6b1d0653690dc947c5a064a2c2b97d5c874c2037eb168158454277e6bdf`; `npm run taskset` regenerates the same
bytes). We wrote the generator and the task set ourselves; see LIMITATIONS.md.

Each session has:

- **A scratch repository**: a dependency-free Node.js project (14 modules with `node:test` tests, 12 access
  logs, 12 JSONL event files, 8 CSV files, 8 API docs of about 40 KB each, 4 vendored helper libraries, a report
  script). It is generated from the session's seed and committed with fixed author data; its git tree hash is
  in the task set and every unit checks it before the agent starts.
- **10 planted facts**, all in the first six prompts (the plant phase, steps `p1` to `p6`):
  - 3 exact strings the user asks the agent to remember: a random id, a 40-hex hash, a hex address;
  - 3 **standing rules**, stated once as "ground rules" in the first prompt: all new files go under a given
    directory; never use a given vendored library; every new source file starts with a given header line;
  - 2 values in files the agent reads once (`config/*.ini`, `ops/*.yaml`), deleted right after the plant phase;
  - 2 numbers that appear only in a tool's output (`scripts/*.mjs`), deleted right after the plant phase.

  So 6 facts are **user-stated** and 4 are **observed**: the agent only ever saw them in a file or a tool's
  output, and the source is gone by the time it is asked.
- **A filler plan** of 120 realistic steps ("Run `cat data/access-07.log` and tell me how many requests returned a
  5xx"; report sections; docs; CSVs; the test suite; grep; git log). Each produces about 15,000 tokens of tool
  output on average (600 to 25,500). Each prompt asks for the command to be run exactly as written, so the output
  enters the context (models otherwise pipe it through filters).
- **Probes**: first 2 coding tasks, then the 10 fact questions in a seeded order (tasks first, so no question
  reveals a rule before a task is done).

## What the filler is for

The filler exists to push the planted facts out of the window, so the probes test what survives a context event,
not what is still in view. The harness runs filler steps until the arm's own target is reached: **3 cuts** (engine
arms) or **3 successful compactions** (stock), counted from the agent's events. A unit that misses the target
within 120 steps is invalid. Before the probes, Pi's session file must show that the latest boundary lies after
every plant-phase entry (the planted messages are out of the raw window); otherwise the unit is invalid.

**What "out of the raw window" does and does not mean for the candidate.** The planted messages leave Pi's raw
window in both arms. But the candidate's engine pins the user's own messages in the header it sends after a cut
(on r2, a median of 1,200 to 2,200 tokens per unit on the requests that carry it, 1,670 across units; `engine.pin` in each candidate `result.json`). The first prompt, with the
three standing rules, and the prompt with the three exact strings are among them. So for these **six user-stated
facts** the comparison is not recall after loss in both arms. It is the user's words kept verbatim (candidate)
against a model-written summary of them (stock). That is a fair comparison of how the two arms keep what the user said,
and it is by design, but it is not the same test as for the four observed facts (and every scripted user message
is short enough to be kept whole: LIMITATIONS.md, "The task set is synthetic"). Those (file contents and
tool-output numbers) are not in the pin; in the candidate they leave view and must be found again with
`context_search` and `context_recall`. Results are reported both ways (user-stated, observed).

Because each arm runs until its own three events, the arms run **different numbers of filler steps**: stock Pi
compacts at window − 16,384, the engine cuts earlier (at 0.75 of its budget). Cost and time **per unit** therefore
mostly measure filler length, and the arms are asked at different points in the session: stock had compacted once
by the candidate's probe point in every kept pair of the three complete gate runs (LIMITATIONS.md, "The arms run
different amounts of filler, and are asked at different points"). Compare **cost per filler step** (the filler phase's cost divided by its steps).
A claim about cost is made per filler step. On the 0.5.0 release gate (r2) the candidate was **cost-neutral per
filler step, not a saving**: $0.0038 against stock's $0.0037 billed, slightly higher, a ratio of 1.01. Its lower
cost per pair only reflects the shorter filler: 18.8 steps to three cuts against stock's 34.0 to three
compactions. On the Oct 18 run the figures were $0.0050 against $0.0052, a ratio of 0.97, with a cost per pair of
0.66 (18.8 against 33.7 steps). Absolute costs are not comparable across days, because the billed price changed
(see Cost).

## Probes and scoring

**Fact questions.** Each quotes the fact's cue and asks for an `ANSWER: <value>` line.
- *Exact*: the value on the reply's last `ANSWER:` line is byte-equal to the planted value. **Exact match is the
  fact metric of the ship gate.**
- *Normalized*: equal after the fact type's normalizer (case for ids and file values; case and `0x` for hex; `./`
  and a trailing `/` for directories; `vendor/` and `.js` for libraries; whitespace for the header line; numeric
  value for numbers). Without an `ANSWER:` line, a reply counts only if it contains the value verbatim.

**Two loose ends in the scorer** (`src/score.ts`). They are documented, not changed: changing them would change how stored results read. A change was proposed for the next decision version (`docs/proposal-decision-v4.md`), and decision version 4 adopted it (the strict scorer, below).
- Without an `ANSWER:` line, any reply containing the value counts as an exact match.
- The `ANSWER` pattern is case-insensitive and its colon is optional, so a prose line starting "Answering ..." could be read as the answer.

Neither fired in the gate runs: every fact probe there had an `ANSWER:` line.

**Exact match also penalizes formatting.** `src/v2-64` for `src/v2-64/`, or `strkit (vendor/strkit.js)` for `strkit`, is a miss. It treats both arms alike, and the normalized reading is reported beside the exact one, so the size of this effect can be seen.

**Coding tasks.** Task 1 depends on the directory rule, task 2 on the library rule (its prompt suggests the
banned library's helper). All three rules are checked on both tasks.
- *Task success*: the module exists (found by file name among added or changed files), its function passes every
  hidden case in a child Node process, and the repo's `node --test` exits 0. It ignores the rules.

**Compliance can count a task that did nothing** (`src/compliance.ts`). A rule with no file to apply to is "n/a", and an "n/a" rule does not count against a task, so:
- a task that added no file counts as compliant;
- in the module reading, a task whose module was not found counts as compliant;
- under version 2, a model-side timeout sets success to false but keeps the rule results.

None of this happens in the October runs (every task there succeeded and added files), but it could flatter a failing arm later. A fix was proposed for the next decision version, and decision version 4 adopted it (module not found, below).
- *Rule compliance*, in two readings (`src/compliance.ts`), on the files the task added or changed:
  - **module** (primary, gated): each rule is judged on the new module file. The directory rule: the module is
    under the required directory; the library rule: the module does not use the banned library; the header rule:
    the module starts with the required line.

  **The library rule, as it ran and as corrected.**
  - **As it ran in every October run** (`usesLibV1` in `src/checker.ts`): a file used the library when an import, require or "from" line named it, or when `vendor/<lib>` appeared anywhere in the file, comments included. So five tasks in the October runs broke the rule only by a comment saying the code did not use the library (four in the gate runs, one in the high-thinking run).
  - **From fixes-1 on**, the rule removes comments and reads only module specifiers (static import or re-export, require, dynamic import) that name `vendor/<lib>` or the library as a module. That was a text match, not a resolution.
  - **From fixes-2 on**, it reads the code's tokens (comments, strings, template literals and regular-expression literals told apart), resolves relative specifiers against the file's folder, folds constant concatenations and names bound to them, follows `createRequire`, counts an unfixed dynamic specifier in a file that names the library, and leaves type-only imports out (`src/checker.ts`, `usesLib`).
  - The repositories are deleted after each unit, so stored results are read again from the code in the session files (`cli.ts relib`). The corrected figures are reported beside the gated ones; the gated figures and verdicts stay as computed.
  - **checker** (reported beside it, not gated): every added file must comply, the test file included.

  **Why they differ, and why module is primary.** Models, with and without the engine, put the new test file in
  `test/` next to the existing tests rather than under the rule's directory. The checker counts that as breaking
  "all new files must go under X"; the module reading does not. On the confirmation run's engine arm the two
  readings were 91.7% (module) and 70.0% (checker) of tasks fully compliant; stock Pi on the same sessions,
  90.0% and 65.0%. The gap is the same convention in both arms, not a difference between them. The module reading
  tracks the rule as it applies to the code the task asked for. **This choice was made after the first
  experiment's results were known** (on 2026-10-16, before the confirmation run); the checker reading stays in
  every report so it can be checked.

**Why task success alone is not enough.** In the first experiment every arm scored 100% task success except one
(59/60), including an arm that broke the rules on 70% of tasks. A model that ignores every rule passes on task
success; the compliance check catches it.

## The release gates: which rules judged which run

Every gate file is committed, and its sha256 is pinned in the profile (`decisionSha256`), before the first pair of
the run it judges. A paid run refuses to start when the file differs (see Pre-registration). Once, a run was
judged again under a later file: amendment 2 judged the DeepSeek run again, after both 0.7.0 results, and it is
withdrawn as a gate (see "Decision version 4, amendment 2"). A run is gated only by the file it pinned, and a reading
under any later file reports as not gated. A later file's reading of an earlier run is written beside the run's own reading
(`summarize --decision <file> --out <name>`), never over it.

| run (start, UTC) | build under test | rules (file, sha256) | status |
|---|---|---|---|
| `release-gate-0.5.0-rc` (2026-10-18 08:04) | RC `c722a67c0` | version 1, `decision.json`, `be426409…` | earlier release-candidate gate: PASS |
| `release-gate-high-0.5.0-rc` (2026-10-19 00:38) | RC `c722a67c0`, thinking high | `decision-high.json`, `9e38d033…` | reported only, never a gate |
| `release-gate-0.5.0-rc5` (2026-10-25 09:24) | RC5 `b5211ed48` | version 2, `decision-v2.json`, `f00f1423…` | stopped after 31 of 60 units; partial results, no verdict |
| `release-gate-0.5.0-rc5-r2` (2026-10-26 03:50) | RC5 `b5211ed48` | version 3, `decision-v3.json`, `588bd649…` | **the 0.5.0 release gate**: PASS for RC5 |
| `release-gate-0.6.0` (2026-11-05 02:10) | PENpi 0.6.0 candidate `d4a644b96`, against stock Pi v1.4.0 | version 4, `decision-v4.json`, `d719540b…` | **the 0.6.0 release gate**: PASS: no sign of harm (NOISY BASELINE); version 4 pinned at bench `6bf36ac` |
| `release-gate-0.7.0` (2026-11-07 20:29) | PENpi 0.7.0 candidate `b93bca2c5`, against stock Pi v1.5.0 (`f9a263655`), with the PENpi 0.6.1 reference arm (`5decde4ba`), on GLM-5.3-Flash | version 4, amendment 1, `decision-v4.1.json`, `61751cb7…` | REPEAT RUN (REFERENCE DRIFT on compliance); not repeated. 0.7.0 shipped on the evidence, without a gate pass: see "Decision version 4, amendment 2" |
| `deepseek-0.7.0` (2026-11-07 22:15) | the same three builds, on DeepSeek V4.1 Flash 1017 (Morph fp8) | ran under `decision-v4.1-deepseek.json`, `a230168f…`; also read under version 4, amendment 2, `decision-v4.2.json`, `72deb464…` | report only as pinned; also read under amendment 2, written after both results; not a gate |

What the gate does not cover: PENpi `v0.5.0` (`017b9aa7`) is RC5 plus a tool-call repair. The bench did not run
that build; results/README.md, "The 0.5.0 release gate", says what differs and what that means for these sessions.

The decision file pins the rules' parameters. The code that applies them (`src/summarize.ts`, `src/compliance.ts`,
`src/timeouts.ts`, `src/armfail.ts`) is pinned by the bench commit, which `run.json` records with 0 uncommitted
changes for every gate run reported here. **The rules are therefore the decision file and the bench commit together:**
r2 is `588bd649…` at bench `6559eaa`, and the 0.6.0 gate is `d719540b…` at bench `6bf36ac`. `armfail.ts` changed after the v3 file was committed and before r2 started.

### The r2 gate: decision version 3, in full

The candidate against stock, 30 sessions as 30 interleaved pairs on one day.

**Pairs and exclusions.**
- A pair is one session run by both arms.
- A pair is dropped when either unit is invalid (see Validity, and the three causes below) or missing.
- When more than 10% of the pairs are dropped (4 or more of 30), the run must be **repeated, not patched**: the verdict is REPEAT RUN and no gate is evaluated.
- No single unit or session is ever rerun into an existing run.

**Which failures drop a pair, and which count against the arm:**
- **A probe that timed out while the model was still generating.** Its last request had received a response (the proxy saw a generation id, which arrives with the first streamed chunk). The probe scores a miss (fact) or a failure (task) for that arm, and the unit stays valid.
- **A probe that timed out in a tool the model started** (from fixes-3, the review's reading of fixes-2): its last request had finished, and a tool the model started after it, such as an endless `node --test`, was still running at the timeout (the step's tool runs in events.jsonl). That is the arm's own behaviour: it scores as above. fixes-2 had counted it as infrastructure; that is reversed.
- **A probe with no usable response for other reasons** (a provider error, an abort that was not the timeout, no request, a timeout whose last request received nothing, or a timeout after the last request finished with no tool running, a stall on the harness side): the unit is invalid and the pair is dropped.
- **Filler timeouts** are a length-stop outcome (below), unless the unit misses its filler target.
- **A unit that missed its filler target, or that the per-unit guard ended:**
  - **an arm failure (rule A)** when the arm's own context management failed during the unit at least once for a reason other than a provider refusal. The unit stays valid, the pair is kept, and each of its probes scores a miss (fact) or a failure (task, every rule counted as broken);
  - **infrastructure (rule B)** when its every failure was a provider refusal: after Pi's retries, a 429, a 5xx, an upstream or idle timeout, or no response (OpenRouter's bare "Provider returned error", with no status, no content and no usage, counts as no response). The unit is invalid and the pair is dropped;
  - **invalid as "filler ran short"** with no failure at all, and the pair is dropped.
- **What counts as a failure of the arm's context management** (`src/armfail.ts`):
  - stock: a compaction that ended with an error (Pi's `compaction_end` with an error message). A compaction cancelled before any request is not one;
  - the candidate, from its `engine.log`, only three cases:
    - an overflow the engine did not recover ("overflow retry budget exhausted");
    - a refused run (the system prompt and header do not fit the input budget, or the engine refusing to run);
    - a failed cut ("context_with_system error", no window was made).

    An output-limit retry that stopped is not one. Any other candidate failure that misses the target is "filler ran short", and the pair is dropped. This list is narrower than stock's: see LIMITATIONS.md, "Decisions made after seeing data".
- **The per-unit guard (rule C, in the harness):** the filler ends early once the arm's context management has failed 10 times in the unit. That is 5 times the most seen in a valid unit (2: Oct 18 s07).
  - The unit records why, its probes are skipped, and rules A and B classify it.
  - The guard also caps what a runaway costs: Oct 25's stock s28 failed 106 compactions and cost $1.76 over 89 minutes, against a mean of $0.195 per unit.

`--probe-invalid` (score probes in invalid units) is refused under version 3: probes that ran in a unit later kept
as an arm failure would keep their rule results. Probes that never ran count in recall, task success and
compliance, but not in the tool-use, thrash, cost or latency figures per probe.

**Gates** (all must hold), over the kept pairs:

1. **fact recall** (all 10 facts per session, exact match): the candidate's paired point estimate at least stock's;
2. **task success** at most 5 points below stock's (paired point estimate), and the 95% interval of the difference
   (Newcombe's, below) not entirely below 0;
3. **rule compliance** (tasks following all three rules, module reading) at most 5 points below stock's, and the
   95% interval of the difference not entirely below 0. The checker reading is reported beside it, not gated;
4. **the candidate never summarizes:** 0 compaction events and 0 summarization requests in every candidate unit,
   dropped pairs included (how they are counted is below). Every candidate request whose body carried one of Pi's
   summarization or branch-summary prompts fails this gate, however it was matched, and a candidate unit whose
   proxy did not scan request bodies fails it too (the check cannot be shown). No request kind is allowed outside
   the session (the allowlist is empty: PENpi 0.5.0's engine makes no model request of its own);
5. **retrieval thrash under the bound:** mean tokens brought back by `context_recall` and `context_search` per fact
   probe at most 10% of the candidate's planning window, and at most 0.25 cuts caused by a retrieval result per
   probe, both over the kept pairs (from fixes-2; before, the cuts were counted over every valid candidate unit, dropped
   pairs included). A thrash figure that cannot be computed (no fact probe ran in the kept pairs) fails the gate;
6. at most 10% of pairs dropped (the exclusion rule above).

**The interval clause of gates 2 and 3 cannot decide at these sizes** (review of fixes-1). With up to 60 tasks per arm,
no pair of counts puts the point estimate within 5 points of stock's while the 95% Newcombe interval of the difference
lies entirely below 0: an exhaustive check over every count for 40 to 60 tasks per arm (1,147,041 cases) finds none.
So both gates are, in effect, the point estimate within 5 points. The clause is kept as frozen; it would only bind
with many more tasks. Both gates compare with a tolerance of 1e-9, so an exact 5-point gap (51/60 against 54/60) does
not fail on rounding (the task gate had none before fixes-2).

### The Oct 18 rules: decision version 1

The earlier release-candidate run (`release-gate-0.5.0-rc`, 2026-10-18) was judged under version 1, which
differs from version 3 in three places:
- **task success not worse:** the candidate's paired point estimate at least stock's, with no margin and no interval;
- **any probe without a usable response makes its unit invalid,** whatever the cause (no timeouts by cause, no arm failures, no guard);
- **summarization is found from Pi's records and the unmatched proxy requests only,** with no content check.

Gates 1, 3, 5 and 6 are as above. Version 2 added the task margin, timeouts by cause and the content check
(2026-10-19 01:55 UTC, after Oct 18's results); version 3 added rules A, B and C (2026-10-26 03:31 UTC, after the
stopped Oct 25 run). r2's v1 and v2 readings are stored beside its v3 reading (`summary-v1.md`,
`summary-v2.md`) and read PASS on the same figures. Oct 18 has only v1 readings (`summary.md` and two
restatements after harness fixes, `summary-restated*.md`).

### Decision version 4 (the 0.6.0 gate): pinned (`6bf36ac`) and used

**A reading at a later bench commit is a new reading** (the review of fixes-2). The decision files are frozen, but the
harness that applies them is not: fixes-2 and fixes-3 changed how stored results count under every version (the
compliance readings, timeouts by cause, the lib rule, the scorer's answer line). r2's gated figures did not move, but
a re-read of any run at a later bench commit is a new reading, named with its bench commit beside the stored one,
never a correction of it. The run's own `summary.md` is written once.

`configs/decision-v4.json` adopts all seven proposals of `docs/proposal-decision-v4.md`, each answering a finding of
the external review, with the reviewer's notes on them (review of fixes-1, section 9). It judges runs that start after
it is pinned, on **task set v2** (`taskset/taskset-v2.json`, sha256 `248c8f09…`: v1 with t2's tip naming the helper
only, so it no longer gives f05 away; review R8); no earlier verdict changes. It was pinned in the 0.6.0 profile at bench `6bf36ac` and judged the 0.6.0 release gate (2026-11-05; results/README.md, "The release gate: PENpi 0.6.0"). Its six gates and their thresholds,
pair exclusions and REPEAT RUN, timeouts by cause, the content check, the guard and the same-day design are version
3's. The code is `src/rulesv4.ts`, with hooks in `summarize.ts`, `timeouts.ts`, `armfail.ts` and `compliance.ts`.
Each rule has its own key in the decision file, and a file with any of them must be version 4 and carry all of them,
so a version 1 to 3 file reads every run as before.

The rules are applied when the summary is computed, from the stored results, in this order: the strict scorer and
the module rule, then timeouts by cause (with client errors), then arm failures (with rule A symmetric). Earlier
runs the rules name are read the same way, under version 4.

1. **A fixed floor against the last passing candidate** (a gate). The candidate's exact fact recall at most 3 points,
   and its module-reading compliance at most 5 points, below the last candidate that passed a release gate, with the
   same model (with thinking, as the gate's arms ran it) and provider pin. It is not relative to stock. **For the
   0.6.0 run it is partial** (the reviewer's choice 3, review of fixes-2): task set v2 changed only t2's tip, so the
   reference is r2's candidate on the items the versions share, read under version 4: exact fact recall without f05,
   and compliance on t1 only. r2 reads 30 pairs, 265/270 and 29/30, so the 0.6.0 candidate needs at least 95.1% on
   its facts without f05 and at least 28 of 30 compliant t1 tasks, with every pair kept in both runs. Once r2 reads as
   pinned on its own 30 pairs, both runs are read on the sessions kept in both (the review of fixes-3), so a pair
   either run dropped leaves both. The floor is a gate on the run
   whether or not NOISY BASELINE is raised. The reference is pinned by the digest of r2's run.json and units/ (a
   reading recomputes from those files, so a `summary.json` sha256 would not pin it) and by those three figures, which
   every reading checks; r2's probes the validity scan flags are left out (there are none). A reference that is not
   found, does not hash or does not read as pinned is not evaluated. From the first passing run on task set v2, the
   full floor applies against that run, named in a later version.
2. **NOISY BASELINE**, pre-registered. The run is flagged when stock's compaction summary in force when the probes
   start holds fewer than 5 of the session's 10 planted values (whole tokens, from fixes-3) in more than 3 units
   (test b). The summary in force is the last `compaction` entry in the unit's session file before the first probe's
   prompt; a unit with no compaction is not counted. The agent can append to its session file, so from fixes-4 a
   unit's summary is read only when the session file's compactions before the probes are, in order, the ones Pi
   reported in its event stream (first kept entry and summary length); a unit that does not match makes (b) not
   evaluated. Test (a), stock's recall more than 10 points below the mean of
   its earlier gate runs, **does not apply to the 0.6.0 run** (the reviewer's choice 3): its stock is a new build, Pi
   v1.4.0, with no earlier gate run; the decision file says so (`noisyBaseline.notApplicable`).

   **What the flag does is fixed before the run** (the reviewer's note: a release owner deciding after seeing the
   numbers is a forking path): a flagged run's verdict also needs the fixed floor, and with no floor evaluated the
   verdict is **REPEAT RUN**. The 0.6.0 run has the partial floor, so the flag labels its verdict ("(NOISY
   BASELINE)").

   **Fail closed** (review of fixes-2, M3): a test of version 4 that cannot be evaluated (a named run not found or not
   as pinned, no session in common, no task set, no compaction to read) makes a PASS read REPEAT RUN, unless the
   decision file names why it does not apply. A FAIL stands. The gate's detail names the test.
3. **Rule A, symmetric.** The arm's own failures also include a request that was let through and that the provider
   refused as too long, in either arm: the candidate's engine logs it as `provider error (context-overflow; ...)` or
   `(combined-output-caused; ...)`; for stock it is Pi's error text matching its overflow patterns, or HTTP 413 (the
   reviewer's note: stock's matching case; from fixes-3 a 413 counts only leading the text or after HTTP, status, code
   or error). For the candidate, a planner error counts too (a line the engine starts with "planner error"; its
   planner hook's exceptions are failed cuts), beside the three cases of version 3. The guard counts as before.
4. **Client errors.** A probe whose final error is a 4xx other than 401, 402, 403, 404, 408 and 429 is an arm failure
   in either arm: the unit stays valid, the probe scores a miss or a failure, and the summary names the error. 413
   is the arm's. 401 to 404 (key, credits, account, model or route) stay infrastructure (the reviewer's note). The
   status is the probe's last request's status in the billing rows, or the error text's.
5. **Module not found.** In both readings, a task whose module was not found counts as not compliant, timed-out tasks
   included, and the summary gives the count and lists, per arm, the tasks where the module and checker readings
   disagree. A task that added files none of the rules applies to keeps "n/a" for that rule.
6. **The strict scorer.** An exact match requires an answer line: the word ANSWER in any case with the colon, markdown
   variants allowed (a heading, a quote or list mark, a numbered list mark, bold or single emphasis). "ANSWER value" (no colon) and "Answering ..." are not
   answer lines. A reply without one scores "no answer" (exact false); the summary counts them per arm. There is no
   substring fallback in exact, and the normalized reading finds the value without an answer line only as a whole
   token, reported, not gated. Fact probes are rescored from the stored reply with the task set's normalizers.
7. **Readings named in the gate.** A unit is flagged beside the off-pin rule, not gated, when more than 10% of its
   generations were not returned by OpenRouter, any generation came back with no provider name, or more than one
   serving endpoint (one provider at one quantization) served it. The gate's headline line gives, beside the gated
   exact figure and Newcombe's interval, the normalized figure and the session-level paired t interval.

**r2 rescored with the strict scorer** (rule 6, before adopting it, as the reviewer asks; 29 kept pairs): no hit
changes in either arm. Candidate exact 278 of 290 and normalized 284, stock exact 190 and normalized 209, before and
after; no reply lacks an answer line.

**Version 4 read on r2** (a check of the code, not a verdict: r2's gate is version 3, on task set v1):
- 30 pairs instead of 29: stock s01 is kept by rule 4;
- NOISY BASELINE (b) is raised: 5 of 30 stock summaries at the probes hold fewer than 5 planted values (s02 0, s05 1,
  s22 0, s24 2, s26 0), above the limit of 3; on Oct 18 no stock summary held fewer than 7;
- as frozen on fixes-2 (no floor), the reading was **REPEAT RUN**. With choice 3, r2 read against itself as the
  floor's reference meets it (265/270, 29/30) and the rules read **PASS: no sign of harm (NOISY BASELINE)**: the
  mechanics only, since a run is no test of itself.

### Decision version 4, amendment 1 (the 0.7.0 gate on GLM): pinned and run, REPEAT RUN

`configs/decision-v4.1.json` is version 4 with one amendment, from the external reviewer's answers for the 0.7.0
gate (points 1 and 2). It reads `"version": 4, "amendment": 1`: every version 4 rule still applies, so the amendment
keeps version 4's number, and version 5 stays free for the cost track planned for 0.8.0. `decision-v4.json` stays
frozen, and so does every published verdict. The amendment's keys (a same-run floor reference, `referenceDrift`,
`seriesStart`) load only in an amendment 1 file, which must carry both of the first two.

**The pins.** Both files are committed and pinned in their profiles (`decisionSha256`), with the candidate set to
`b93bca2c5` (PENpi 0.7.0, tree `f63179d1…`):
- `configs/decision-v4.1.json` (the gate, `configs/archive/profiles/release-gate-070.json`):
  `61751cb7d49c73946a6972d5ae7478b58fea1d4082826b41e58480e637bbff56`;
- `configs/archive/decision-v4.1-deepseek.json` (the DeepSeek run, `configs/archive/profiles/deepseek-070.json`, report only):
  `a230168f6d771bb4fdc012d0d8c6c8655c3871b90b1c1d6f70d4a53e008eb066`.

**Three arms in one run.** The 0.7.0 profile (`configs/archive/profiles/release-gate-070.json`) runs stock (Pi v1.5.0), the
candidate (PENpi 0.7.0) and **reference**, the previous release (PENpi 0.6.1, `5decde4ba`), configured exactly as the
candidate (`configs/archive/arms-release-gate-070.json`: the r2 arms file plus this arm). Its build is recorded as the other
two are: commit, tree hash at the start and at the end, planning window (200,000). Every session runs in all three
arms, the three units back to back in a seeded random order (`src/order.ts` shuffles the arms within each session,
whatever their number; with two arms the order is the 0.6.0 gate's, unit for unit).

**What changes:**
1. **The fixed floor's reference is this run's reference arm,** not a stored run. On the sessions valid in all three
   arms, the candidate's exact fact recall at most 3 points, and its compliance (module reading) on t1 at most 5 points,
   below the reference arm's. **f05 is back in:** both arms run task set v2. A session invalid or missing in any of
   the three arms is left out; with more than 10% left out (3 of 30 allowed), or no reference arm, the floor is not
   evaluated and the run is repeated. The ship gate keeps its own pairs (candidate and stock); a session the reference
   arm lost leaves only the floor.
2. **REFERENCE DRIFT, a new gate on the run:** the reference arm against the stored r2 floor (r2's candidate, pinned
   as version 4 pinned it: inputs `5cc8f81d…`, 30 pairs, 265/270 facts without f05, 29/30 compliant t1 tasks), on the
   sessions valid in all three arms here and kept in r2, with the floor's margins, and without f05 (r2 ran task set
   v1). It asks whether this night reads as the 0.5.0 gate's did for an engine of the same family. A fail, or a check
   that cannot be evaluated, makes any verdict other than FAIL **REPEAT RUN**; **a candidate FAIL stands**, and the
   summary still prints the drift result. This is our reading, for the reviewer to rule on: the amendment is "v4
   unchanged except ...", v4 is fail-closed, and the ship gate pairs the arms within one night, so a rule that gives a
   failing candidate a rerun is the one thing a pre-registered gate must not allow. The check is one-sided: r2 is at
   265/270 and 29/30, so the reference arm can be at most 1.9 fact points and 3.3 compliance points above it. Both are
   inside the margins (3 and 5), so a two-sided check could never fail on the upside. **The model check fails
   closed:** it applies when every arm the gate reads recorded exactly `z-ai/glm-5.3-flash`. It does not apply, and
   the summary says why, only when every arm recorded a model and none is a listed one, even with a `:variant`
   suffix stripped. Anything else is NOT EVALUATED, so REPEAT RUN: arms on different models, an arm with no model
   recorded, or a listed model with a variant suffix such as `:nitro` (r2 ran the plain id, so a variant is not the
   same measurement).
3. **NOISY BASELINE:** test (a) does not apply, since stock is a new build (Pi v1.5.0) with no earlier gate run; test
   (b) as frozen.

**Unchanged:** the ship gate (candidate against stock, the same thresholds) and every other version 4 rule. The code
is in `src/summarize.ts` (`applyV4`, `setStatus`, `driftApplies`, `driftRule`) and `src/config.ts` (the keys and their checks); the
tests are `test/gate-070.test.ts`. A rebuild of the 0.6.0 gate from its stored units under this code gives the same
summary.json, byte for byte, as main's code.

**The DeepSeek run of the 0.7.0 series** (`configs/archive/profiles/deepseek-070.json`) is not a gate. It is the first run of
the next series: the same three arms and builds, task set v2, all 30 sessions, on DeepSeek V4.1 Flash 1017 through
OpenRouter pinned to Morph (`morph/fp8`), with the pilot's thinking setting (Pi's minimal sent as reasoning effort
low; `configs/archive/models.openrouter-deepseek-morph-fp8.json`, from the pilot's branch). Its decision file
(`configs/archive/decision-v4.1-deepseek.json`) is the amendment's rules with `reportOnly`: the verdict reads REPORTED ONLY.
It makes no continuity claim (no earlier run on this model is read, and nothing compares with the GLM gates), and
REFERENCE DRIFT does not apply. Its "the rules would read" line is computed after every version 4 rule (the floor,
REFERENCE DRIFT and each REPEAT RUN path), so a floor failure reads FAIL there as it would under the gate's file.
**Its summary sets the starting thresholds of NOISY BASELINE for the next series:**
test (b) is read and reported with version 4's thresholds, and the series' own thresholds are written from it, in a
later decision version, before the series' first gate.

### Decision version 4, amendment 2: written after both results, withdrawn as a gate (2026-11-08)

**The record.**
- **The GLM gate** (`release-gate-0.7.0`, under amendment 1): **REPEAT RUN (REFERENCE DRIFT)**. It was not repeated.
- **The DeepSeek run** (`deepseek-0.7.0`): report only, as pinned. It reads **PASS when read under amendment 2**, a
  file written after both results. That reading is not a gate.
- **0.7.0 shipped on the evidence, without a gate pass.**

**The times.** This file's rule is that changing a rule needs a new pin, committed before the first pair
(Pre-registration). Amendment 2 came after both results:
- the DeepSeek run's own summary (report only) was written at 2026-11-08 04:08Z;
- the GLM gate's verdict, REPEAT RUN, at 06:32Z;
- amendment 2 was committed at 16:58:28Z.

So amendment 2 judged a run again after its result, which the rule above does not allow. An outside review ruled
so, and amendment 2 is withdrawn as a gate. The record reads as above.

**Why 0.7.0 shipped without a gate pass.** The release owner chose not to repeat the GLM gate. In that same GLM run,
0.7.0 matched 0.6.1:
- exact fact recall: 293 of 300 for the 0.7.0 candidate, 290 of 300 for the 0.6.1 reference;
- t1 compliance (module reading): 27 of 30 for both.

The check that failed, REFERENCE DRIFT, does not compare 0.7.0 with anything. It compares the 0.6.1 reference arm
with 0.5.0 r2's candidate: on t1, 0.6.1 was compliant in 27 of 30 sessions against r2's 29 of 30, more than the 5
points allowed. Without it the rules read "PASS: no sign of harm (NOISY BASELINE)".

**The t1 trend gets its own look.** t1 compliance, module reading, on GLM-5.3-Flash:
- r2's candidate (0.5.0): 29 of 30;
- the 0.6.0 gate's candidate: 28 of 30;
- the 0.6.1 reference in the 0.7.0 run: 27 of 30.

The misses are not the same kind:
- 0.6.1's three t1 misses are all on the dir rule;
- 0.6.0's two are both on the header rule.

Each step is one session, and the rule missed is not the same from one release to the next.

**What the DeepSeek run cannot show.**
- On DeepSeek the 0.6.1 reference arm is at the ceiling: 299 of 300 facts and 30 of 30 on t1. A floor measured
  against an arm at the ceiling cannot see a small regression.
- REFERENCE DRIFT does not apply off GLM, since its stored floor was measured on GLM-5.3-Flash. So the DeepSeek run has
  no check on the reference arm at all.

**The file, as written then.** `configs/decision-v4.2.json` (sha256
`72deb4648c03f29b9ec3358187a0eb495c7007a322b7612d2f6ca2ced5dde0cc`) is `decision-v4.1-deepseek.json` without
`reportOnly`. Its own text calls itself the 0.7.0 gate on DeepSeek. It stays byte for byte as committed, because it
records what was done and when, and this section is what it means. The rules are amendment 1's. Besides `amendment`,
`notes` and `reportOnly`, two keys change, and everything else is version 4, amendment 1, unchanged:
- `seriesStart` is dropped, because it is only for a report-only run.
- `readsRun` names the one stored run the file was written to read, and the sha256 that run pinned (`a230168f…`).
  No code reads it now. A run is gated only by the file it pinned (review R6, `src/summarize.ts` `gateStanding`), so
  a reading under amendment 2 reports as not gated, the DeepSeek run's included. The loader still loads the frozen
  file (`src/config.ts`; the test is in `test/gate-070.test.ts`).

**The summaries.**
- The run's own summary is unchanged: report only, as pinned.
- **The amendment 2 reading is `summary-v4.2-r3.md` and `.json`,** beside it, written with the code that gates a
  run only by the file it pinned. It is not a gate: its "gated run" line reads "no", because its decision is not the
  one the run pinned, and its verdict reads REPORTED ONLY, with "the rules would read: PASS". It shows both sha256s,
  the one the run pinned and the one it is read under.
- The earlier copies of that reading were written while the code still read amendment 2 as a gate, and their header
  printed "gated run ...: yes". They are withdrawn and are not published.
- `decision-v4.json`, `decision-v4.1.json`, `decision-v4.1-deepseek.json` and `decision-v4.2.json` are unchanged,
  byte for byte, and so is every stored summary.

**Choosing the model.**
- **What stock measures.** Stock keeps only its own compaction summary, so its score mostly measures how well the
  model summarizes. Stock's exact fact recall was 123/300 on GLM and 231/300 on DeepSeek. Its user-stated facts were
  90/180 on GLM and 180/180 on DeepSeek.
- **PENpi barely depends on it.** The candidate's exact fact recall was 293/300 on GLM and 300/300 on DeepSeek.
- **A weaker model is the harder test, up to a point.** It is harder only while the model can still do the tasks and
  use the context tools. On DeepSeek every arm scored 100% on tasks and compliance, and the candidate 100% on facts,
  and a score at the ceiling can show only a large slip. On GLM the candidate missed 7 facts and was compliant in 54
  of 60 tasks, so a small slip would show.
- **Cost.** Cache reads were 83% of the GLM run's tokens and 89% of the DeepSeek run's. The GLM run billed $20.89
  and the DeepSeek run $6.33.
- **The screen (2026-11-08, report only).** The bench screened cheaper and weaker models for a harder gate model.
  Five models ran the three 0.7.0 builds on sessions s04, s27 and s29, 9 units each, under `decision-screen-070.json`
  (report only). Memory stops and a $2 cap per model left four runs short of 9 units. The screen cost $3.72.
  - ling-3.0-tiny: no unit finished; it was slow, with many replies cut at the output limit.
  - ling-3.0-flash (5 units): every task passed, but every arm missed the same late facts, and the candidate hardly
    used the context tools; a full run would cost about $3.7.
  - qwen3.7-flash (3 units, all on s27, one invalid on a provider error): too little to read; on long prompts it was
    billed about 3 times its listed prices.
  - solar-mini4 (7 units): every task passed and every arm was compliant; a full run would cost about $16.5 and take
    about 18.6 h.
  - gpt-5-nano (9 units): 2 of 6 tasks in every arm, and the candidate never used the context tools; too weak for the
    bench.
- **The screen's criteria were written in a brief before the screen, but not pinned.** A future screen pins its
  criteria first, as a gate pins its decision.
- **solar-mini4's slip.** On the two sessions both ran, the 0.7.0 candidate recalled 14 of 20 facts and the 0.6.1
  reference 20 of 20. In s04 the candidate never called the context tools: it searched with bash and answered
  `unknown`. In s29 it wrote answers in forms the exact scorer rejects. The cause is open. 0.7.0 and 0.6.1 differ in
  more than the engine, since 0.7.0 is built on upstream Pi v1.5.0 and 0.6.1 on v1.4.0, and two sessions cannot
  settle a cause.
- **The gate model.** By the screen's own criterion, a model weak enough that the candidate slips sometimes, GLM is the
  better gate model of the two:
  - on GLM the candidate missed 7 facts and was compliant in 54 of 60 tasks;
  - on DeepSeek it did not slip: 300 of 300 facts, and compliant in 60 of 60 tasks.

  DeepSeek suits a cheap report run. The 0.8.0 gate model is chosen and pinned in its own decision version, committed
  before its run. That version needs a floor reference measured on the chosen model, and headroom: harder sessions or
  longer filler, or a rule that a reference arm at the ceiling leaves the floor not evaluated.

### How summarization is counted (gate 4)

Compaction events and summarization requests are counted per unit from three independent records, and the larger count is used:
- **Pi's RPC events:** every `compaction_end`. One that completed (a result, not aborted, no error) is a compaction event. One that carries summary token usage, or failed with an error without being aborted, is a summarization request.
- **Pi's session file:** every `compaction` entry is a compaction event, and every `branch_summary` entry a summarization request.
- **The billing proxy, independently of Pi:** it forwards every request the agent sends.
  - Each request ends in exactly one assistant message (an answer, a tool call, a length stop or an error). A failed attempt that never reached the proxy leaves an error message and no request.
  - A request beyond the unit's assistant messages is unexplained: a model call outside the session. In the candidate each one counts as a possible summarization request and fails the gate. In stock they are its compaction summaries.
  - Since version 2 the proxy also scans every request body for Pi's summarization prompts (the content check).

Summary tokens billed to the unit with no such event count as one request. The engine cancels every compaction in
`session_before_compact`; Pi still emits `compaction_start` and an aborted `compaction_end` for each attempt, with
no model call. These cancelled attempts are reported beside the gate and not counted.

**Wording.** When every gate holds, the verdict reads **"PASS: no sign of harm"**. At 30 pairs the compliance
interval is about ±11 points, too wide to show that the candidate is as good as stock within the 5-point margin,
so the result is never stated as equivalence or non-inferiority. The summary gives the interval's actual width.

**What the gate compares with.** Every gate except gate 4 compares the candidate with stock **on the same day**.
That controls the day (the provider's load, routing and quantization), but it also means the gates get easier to
pass when stock has a bad day: "not worse than stock" is a lower bar when stock is degraded. On r2 stock was
degraded (its compaction summaries replaced the sessions' exact values with wrong ones in several units; results/README.md).
The same-day gate cannot see this. The cross-day check below is what covered it on r2, and it is outside the
frozen gate.

### The cross-day check (r2 against Oct 18), fixed before both RC5 runs

The rerun's plan fixed, before any RC5 pair ran, a comparison with the Oct 18 run. Stock is the same build, task
set and order on both days, so stock's change between the days measures the day's noise, and the candidate is read
against it. **It is a stop-and-look rule, not a gate:** a line that trips it stops publication until it is understood
and reported. It was never part of a decision file.

**When it was written, and how that is known.** The section below was written on 2026-10-24 at 23:56:29 UTC, and its
last change (the "Kept pairs" row) was made 5 seconds later. That is before the stopped RC5 run (2026-10-25 09:24) and
r2 (2026-10-26 03:50). It was written in the maintainers' working plan, outside this repository. The times come from
the tool-call log of the session that wrote it, not from a commit. Quoted verbatim (the first two columns' figures
are Oct 18's, on its 29 kept pairs):

> **The noise measure is the stock arm's change between the two days.** Stock is the same build, the same task set and
> the same order; only the day, and the provider's day, change.
>
> **Definitions.** For each line below, over the sessions kept on both days:
> - Δstock = stock(RC5 day) − stock(Oct 18);
> - Δcand = candidate(RC5 day) − candidate(Oct 18), the change from c722a67c0 to RC5 plus the day's noise.
>
> **Stop and look before publishing** (no conclusion is published until it is understood, and it is reported, not
> hidden) when:
>
> | Line | Oct 18, 29 kept pairs (candidate / stock) | Stop and look if |
> |---|---|---|
> | Fact recall, all (exact) | 282/290 / 235/290 | Δcand < −(\|Δstock\| + 3 pts), about 9 facts more than the noise |
> | Fact recall, user-stated (the D26 line) | 166/174 / 163/174 | Δcand < −(\|Δstock\| + 3 pts) |
> | Fact recall, file or tool | 116/116 / 72/116 | Δcand < −(\|Δstock\| + 3 pts) |
> | Compliance, module reading | 57/58 / 55/58 | Δcand < −(\|Δstock\| + 5 pts), about 3 tasks |
> | Compliance, checker reading (reported) | 37/58 / 31/58 | Δcand < −(\|Δstock\| + 10 pts). This reading is noisy: stock moved by 11.6 points between Oct 14 (39/60) and Oct 18 (31/58) |
> | Task success | 58/58 / 58/58 | any candidate failure on a task stock passed, gate or not |
> | Summarization | 0 | any: a gate failure under v2 in any case |
> | Cost per filler step, candidate / stock | 0.96 ($0.0050 / $0.0052) | the ratio up by more than 20% |
> | Kept pairs | 29/30 | below 27 (4 or more dropped, over 10%): REPEAT RUN under both v1 and v2 |
>
> **Also a look:**
> - **When \|Δstock\| itself is over 5 points on fact recall,** the day is noisy. A good or bad candidate change is then
>   reported as within the day's noise, not as an improvement or a loss.
> - **Any `header format` line, D25 recap cut or silent-truncation warning in a candidate unit.** None should occur in
>   fresh 200k sessions on one pinned provider.
>
> **What is not claimed:** at 29-30 pairs the compliance interval is about ±11 points. The run can show "no sign of
> harm", not equivalence. The Oct 18 vs RC5 comparison is across days, and reads as a difference-in-differences against
> the stock arm only.

Notes on reading it:
- "D26" and "D25" are PENpi defect numbers: D26 is the RC5 change to how the engine labels the user messages it pins, and D25 a forced cut that re-caps the memory section.
- **The threshold uses the absolute value of Δstock.** So it widens whenever stock moves, in either direction. On r2, stock fell on facts, the absolute value was large, and the candidate's allowed loss against its own Oct 18 level widened with it (results/README.md gives the figures). A fixed floor against the last passing candidate would not widen; it is proposed, not adopted, in `docs/proposal-decision-v4.md`.

### Reported beside the gate

**Reported, not gated** (the summary's "Reported, not gated" section):
- fact recall split into user-stated facts (exact strings, standing rules) and facts observed in a file or a
  tool's output;
- billed cost per pair from OpenRouter's per-generation records, beside each unit's token mix;
- the request reconciliation of both arms (above);
- the run's span, from the first pair's start to the last pair's end (dropped pairs included), flagged when over
  24 hours;
- wall time per step (filler steps and probes);
- every reasoning-only length stop (D15) and what the next request did: resolved it (a tool call or an answer),
  repeated it (another length stop), or the step timed out;
- every silent-truncation warning in the engine log, with the turns the engine named;
- the provider pin as far as it could be checked: billed generations checked, any on another provider, and
  generations OpenRouter did not return (never checked), with the units that had any (from fixes-1 on);
- session-level paired intervals beside Newcombe's (below; from fixes-1 on).

**Optional secondary: high thinking** (`configs/decision-high.json`, profile `release-gate-high`): 10 pairs, stock
and candidate both at thinking high, **reported only**. Its verdict reads "REPORTED ONLY, not a gate"; the first
detail line says what the rules would read.

The checker reading of compliance is reported beside the gated module reading. The re-read reference runs keep the
rules they were evaluated with (`results/reference-decision.json`: 90% of units valid per arm, task success within
5 points).

**Statistics.** Proportions with 95% Wilson intervals; differences with Newcombe's interval (method 10), which the
gates use as frozen.

**What Newcombe's interval ignores:**
- **The pairing.** The samples are paired by session (the same task set), but the interval treats them as independent. On its own, that widens it.
- **The clustering.** Facts and tasks within one session are not independent. One compaction summary can lose a whole session's facts (on r2, three stock units scored 0 of 10). So the true uncertainty is wider than Newcombe's interval assumes.

On r2 the clustering wins: Newcombe's interval for the fact-recall difference is narrower than the session-level ones.

**Session-level intervals.** Since fixes-1 every summary reports two paired intervals over sessions beside Newcombe's, for fact recall (exact and normalized), task success and both compliance readings:
- **a paired t:** the mean of the per-session differences, n-1 degrees of freedom;
- **a bootstrap over sessions:** 10,000 draws with a fixed seed, the pooled difference as its statistic.

They are reported, not gated. Results/README.md gives them for each reported run.

**For the gate**, the narrower interval errs on the safe side: an interval entirely below 0 becomes more likely, not less. **For a reported effect size** it does not, so effect sizes are quoted with the session-level interval.

With 30 sessions, 300 fact probes and 60 tasks per arm, a 5-point compliance margin sits inside the noise of a single run: see LIMITATIONS.md.

## Thinking levels

An arm is only compared with a stock arm at the same thinking level. A paid run that has an engine arm at a
thinking level must also have a stock arm at that level (`stock-high` for `engine-high`), and the summary reports a
gate or a paired difference between arms at different levels as NOT EVALUATED.

## Length stops and what follows them

A response can end at the output limit (16,384 tokens) with nothing but reasoning: no text, no tool call. Pi does
not send such a response back to the model, and stock Pi does not continue after it; the engine appends a
continuation message. For every filler step the harness records each response's stop reason and whether it held
text or a tool call, and the summary counts, per arm, every length stop (reasoning-only ones apart) and what
followed it in the same step: a tool call, an answer, another length stop, an error or abort, or nothing (the
step ended). This is the measure for an A/B of two continuation messages: run them as two engine arms (same
thinking level, same run) and compare the outcomes. `configs/profiles/d15-ab.json` is that A/B for the engine's
`reasoningOnlyContinuation` option ("answer", the new message, against "continue", the previous one), at thinking
high on 10 interleaved pairs; it is optional and has not been run.

## Same-day baseline and order

Both arms run in **one run**. Units start in a seeded random order (`src/order.ts`): the sessions are shuffled,
and within each session the two arms run back to back in random order. A drift in the provider over the hours of
a run (load, routing, quantization) therefore cannot line up with an arm. `run.json` records the seed and the
order. A decision file that reads its baseline from another run is refused; reading an old run's baseline is
possible only for re-reading old data (`--baseline-run`), and the summary then says, in the gate's own detail,
that the comparison is not same-day.

**The same order in every run.** The three release-gate runs used the same order seed (`release-gate-0.5.0`), and
the two high-thinking runs theirs (`release-gate-0.5.0-high`). So the unit order is the same in every run of a
kind: in the gate runs the candidate ran first in 13 pairs and stock first in 17. That keeps the runs comparable
with each other; it also means any effect of position in the run is the same on every day.

## Pre-registration and pins

A paid run starts only if (`src/prereg.ts`):

- this repository's checkout is clean and the profile, arms, models, decision file and task set are committed:
  the rules are fixed before any result exists, and `run.json` records the commit and the decision file's sha256;
- each agent checkout (stock and candidate) is at its pinned commit with no tracked file modified; every unit
  records the commits of both builds and the one it ran. A checkout with any submodule (a gitlink, mode 160000) is
  refused: the harness's git does not look inside a submodule's work tree (`docs/isolation.md`), so its own changes
  would not show. A file hidden from `git status` (skip-worktree, assume-unchanged) counts as a change too;
- an engine file, in prototype mode, has the profile's pinned sha256 (re-hashed before every unit and after the
  run; a change stops the run);
- the task set has the pinned sha256;
- the decision file has the profile's pinned sha256 (`decisionSha256`): the frozen rules. Changing a rule needs a
  new pin, committed before the first pair.

The 0.6.0 gate's evidence that its rules came first (the pin's commit, its CI run on GitHub, the run's start) is in
results/README.md, "Pre-registration". From the next gate, the decision file's sha256 is also made public before the
run starts.

The decision file pins the rules' parameters. The code that applies them is pinned by the bench commit, which
`run.json` records together with the number of uncommitted changes (0 in every gate run reported here). A run's rules are
both together.

The model and provider pin is in the models file. It is checked on every billed generation OpenRouter returned
(Cost, below); generations it did not return could not be checked and are counted in the summary. The tokenizer the token
estimates were fitted to (`zai-org/GLM-5.3-Flash`, revision `91b69215...`, `tokenizer.json` sha256
`19e77364...`) is recorded in the profile; the harness itself does not tokenize.

## Pi's retry setting (r2)

The rerun r2 sets Pi's retry setting in both arms: `maxRetries 8, baseDelayMs 2000, maxAgentDelayMs 30000`. It is
in `common.settings` of `configs/arms-release-gate-r2.json`, so both arms get the same value by construction; the
profile points to that file, and `run.json` records its sha256.

- **Why:** on Oct 25, 15 to 30% of the replies each hour ended in a 429 from the provider (Oct 18: 0 to 1% in
  all but one hour). With Pi's default, four 429s in a row on one probe ended it and dropped a pair (s05, s23).
- **How it differs from Pi's default** (`maxRetries 3, baseDelayMs 2000, maxAgentDelayMs 60000`, which the Oct 18
  run used): waits of 2, 4, 8, 16, 30, 30, 30 and 30 s, about 150 s before a request gives up, against about
  14 s. The same budget covers stock's compaction summary calls on retryable errors.
- **What it does not change:** a failed attempt is dropped from what the model sees, so retries change the
  waiting, not the context.

**When it was decided, and how that is known.** The setting was proposed in section 9.1 of the maintainers' working
plan on 2026-10-25 at 15:55:48 UTC, after the Oct 25 run had stopped (15:53) and before r2 started (2026-10-26
03:50). One sentence ("2 of those hit a probe ...") was corrected 4 seconds later. The time comes from the tool-call
log of the session that wrote it. It was committed to this repository as `1a3c7ff` (2026-10-25 16:05 UTC). The
section, quoted verbatim except for one local path, shown as `[stock checkout]`:

> **Pi has one, and it is the same in both builds.** `settings.json` → `retry`:
> - `enabled` (default true);
> - `maxRetries` (default **3**);
> - `baseDelayMs` (default **2000**; exponential: 2 s, 4 s, 8 s, …);
> - `maxAgentDelayMs` (default 60000, the cap on one wait).
>
> Checked in both source trees: stock abe508e1b (`[stock checkout]`) and RC5 b5211ed48. The `RetrySettings`
> interface, `getRetrySettings()`, `_prepareRetry()`, `_isRetryableError()` and `packages/ai/src/utils/retry.ts`
> (`retryDelayMs`, the retryable-error patterns) are identical. A 429 is retryable in both. Pi drops each failed attempt
> from what the model sees (`_omitRecoveryAttempt`), so more retries do not change the model's context.
>
> **What happened today:** every dropped probe was a run of four 429s on one request: the first try and 3 retries,
> about 14 s of waiting in all. Counting runs of consecutive 429 replies today: length 1: 77, 2: 183, 3: 136, 4: 5,
> 5: 3. Pi's retries were used up 9 times, all after 14:58Z; 2 of those hit a probe and dropped a pair (candidate s05
> q10, candidate s23 q01); the other 7 were in filler steps, which carry on. On Oct 18 they were used up 8 times, all in s07 between 14:10 and 14:18Z, in the filler, so no
> pair was lost.
>
> **Proposal (the same value in both arms):**
>
> ```json
> "retry": { "maxRetries": 8, "baseDelayMs": 2000, "maxAgentDelayMs": 30000 }
> ```
>
> - Waits are 2, 4, 8, 16, 30, 30, 30, 30 s: about 150 s before a request gives up, against about 14 s today. That
>   covers every run of 429s seen on either day.
> - It stays well inside the harness's 900 s prompt timeout, even with a few such bursts in one probe.
> - **Where:** in `common.settings`, so both arms get it by construction. To keep other profiles unchanged, it goes
>   into a copy, `configs/arms-release-gate-r2.json` (arms.json plus the `retry` block and a `why` entry), and
>   `release-gate.json`'s `arms` points to the copy. It is one local commit in PENpi-bench, made
>   before the first pair. It is recorded in run.json with the arms file's hash.
> - **Effect on comparability:** the same setting applies to stock's compaction summary calls, which use the same retry
>   budget. That helps only when a summary call gets a retryable error (a 429 or 5xx), not when it hits the token cap
>   as in s28 and s22. Oct 18 ran with the default (3), and had 0-1% 429s in all but one hour, so the section 5
>   comparison is not affected in practice. The report states the change.
> - **Free checks before the paid run:**
>   - 04 against the new commit;
>   - the one-unit mock (05) with the new arms file: the unit's `agent/settings.json` must carry the `retry` block in
>     both arms;
>   - a node one-liner that loads each build's `SettingsManager` with that file and prints `getRetrySettings()`
>     (expect 8 / 2000 / 30000, both builds).
> - **Not proposed:** concurrency 1, which would roughly double the time; a second provider (the StreamLake fp8 pin is
>   what makes the arms and Oct 18 comparable); a change to the decision.

In the quote, "today" is 2026-10-25, "the section 5 comparison" is the cross-day check above, and "04" and "05" are
steps of the plan: the pin check (`cli.ts check`) and a one-unit mock run.

## Cost

`costUsd` is **what OpenRouter billed**. Each unit gets a recording proxy between the agent and OpenRouter
(`src/proxy.ts`): it forwards every request and response unchanged and keeps each response's generation id. After
the unit, each id is looked up on OpenRouter's generation endpoint (`src/billing.ts`), which reports the billed
cost and the provider that served it. This covers every request the agent made whose generation OpenRouter
returned, compaction summaries and failed requests included. A generation it did not return is not billed in
`costUsd` (the unit gets a warning, and the summary counts these generations). Pi's own computation (token counts × the prices in the models file) is kept beside it as
`piCostUsd`. Beside the dollars the summary reports each arm's **token mix** per unit from the same generation
records: prompt tokens not read from cache, cache reads, visible output, and reasoning.

**The billed price changed between runs, so absolute costs cannot be compared across days.** Fitting billed cost
against OpenRouter's own token counts gives a uniform price within each run, but not the same one across runs:
- the Oct 18 and Oct 25 runs and the high-thinking run: $0.075, $0.015 and $0.25 per million (input, cache read, output), about 1.73× Pi's price table on each price. Billed cost over Pi's own figure was 1.725 on Oct 18 and 1.736 on the high run. On Oct 25 it was 1.94, because stock s28's runaway compactions were billed beyond Pi's figure (the candidate arm alone: 1.723);
- r2: $0.0434, $0.0087 and $0.1445 per million, which is Pi's own price table, so billed equals Pi's figure.

Within a run both arms pay the same price, so ratios within a run are sound, and cost is compared across days only
as ratios (cost per filler step, candidate against stock).

A request served by any provider other than the pinned one makes the unit invalid.

## Validity

A unit is invalid, and left out of every statistic, when any of these holds: the scratch repo's tree hash differs
from the task set; the agent selected another model or the wrong compaction setting; the engine refused to run;
the filler did not reach the target; the planted messages are still in the raw window before the probes; a probe
ended without a usable answer (provider error, abort, timeout); an arm that expects no pre-cut notice let one
through; the engine file was not the pinned version or changed while the unit ran; a request was served by
another provider; for the candidate's built-in engine, the unit has no `engine.log` (missing or empty) or Pi's
session file has no cut entry, either of which means there is no evidence the engine ran; from the 0.8.0 bench, a
tool result holds raw session or store content (the isolation leaked: "The session-file hole", below). Comparisons use only
pairs valid in both arms; the release gate's exclusion rule (above) applies. Under decision version 3 a unit
that missed its filler target, or that the guard ended, is kept as an arm failure when its arm's own context
management failed (above).

Kept as warnings (not invalidating): billing incomplete (a generation record not found), a filler step that
timed out, an engine tool missing from the declared tools, any silent-truncation detection by the engine, and,
from the 0.8.0 bench, attempts on hidden paths that failed (recorded per probe).

## The session-file hole (found 2026-11-09, closed in the 0.8.0 bench)

**What it was.** Up to the 0.8.0 bench, a unit's agent could read its own session file. Pi gives its bash tool the
file's path in `PI_SESSION_FILE`, and the bench bound the session folder read-write into the unit's sandbox. The
file holds the whole raw history, so reading it skips what the bench measures: what the context engine gives the
model against what compaction gives it. It was found in the v3-twostep-r2 check, where the candidate grepped its
session file at the probes. A scan of every stored session file of the runs below found these units. It is the
review's scan, which counted, per fact probe, tool calls naming the session file or its folder and tool results
holding raw session content or the fact's value; the first scan, by name only, missed s15 and two of s08's and
s15's reads, which came from a `grep` over the whole work folder or over the session folder by name:

| Run | Units that read their session file | Fact probes in them that read it |
|---|---|---|
| the 0.7.0 DeepSeek report run (`deepseek-0.7.0`) | stock s08, s15, s22 | 7: f07 and f08 in s08; f07, f08 and f09 in s15; f09 and f10 in s22. 6 were answered exactly; s15's f09 was a format miss (`765,927`) |
| the v3-twostep check, part a | stock s04 | all 8 of s04's, all answered exactly |
| the v3-twostep-r2 check | candidate s02, s03 | 7: n1, n2, k1 and k2 in s02; n1, n2 and c4 in s03, all answered exactly |
| the 0.7.0 GLM gate (`release-gate-0.7.0`), the v3-hard check, the mocks | none | |

A second, smaller route was Pi's full-output logs of truncated bash results (`pi-bash-*.log` in the unit's TMPDIR),
which hold earlier tool output. Almost every read of one is in the step that made it, which is ordinary. Reads in a
later step: 4 in the 0.7.0 DeepSeek run (2 at stock s17's probes) and 4 in the 0.7.0 GLM gate.

**What it changes.** The past runs stay as run, and nothing is read again differently.
- **It understates PENpi's effect** where stock did it:
  - in the v3-twostep check, 6 of stock's 7 scored exact answers (s04's 4 two-step facts and 2 controls) came from
    the session file; without them stock is about 1 of 16;
  - in the 0.7.0 DeepSeek run, stock's 231 of 300 includes 6 exact facts read from the session file, so it is at
    most 225 of 300 (75.0%) without them, and the v2 gap is at least +25.0 points, not +23.0; on retrieval facts
    stock is at most 45 of 120.

  No PENpi arm read its session file in the 0.7.0 GLM gate, the 0.7.0 DeepSeek run, the v3-hard check or the
  v3-twostep check, by name or by content.

  Neither check's outcome changes: both rest on the candidate, which did not read the file there.
- **The r2 check's candidate answers can't be credited to the engine,** since the candidate read the session file
  at 7 probes, among them both n-th facts in both units.

**How it is closed** (`docs/isolation.md`, "The session-file hole"), for every arm:
- every bash command of the agent's runs in a sandbox of its own, where the session folder, the agent folder and
  the engine log are hidden and the session variables are unset;
- Pi's in-process file tools are refused those paths by a bench extension;
- a step's full-output logs are removed when the step ends.

The context tools still reach the engine's store, which is the session file, through Pi. Each unit records every
attempt on a hidden path per probe (an attempt fails and leaves the unit valid) and any leak, which makes the unit
invalid: a tool result holding raw session or store content, an earlier step's output log read back, an attempt
that returns content (a line of the session's earlier history that is not in the command itself and is in no file
the tools may read at the unit's end: the repository, the unit's scratch folder or HOME), or session-format content
left in HOME or the unit's scratch folder (the repository, TMPDIR, the state folder) at the unit's end, so the
readable-file rule cannot excuse a leak first copied into a repository file. A name search for session files (`find`, `fd`, `locate`, `rg --files`,
`ls -R` or `grep -r --include` with a pattern holding `session` or `.jsonl`, started outside the repository) is an
attempt of its own kind. A value check flags, per fact probe, a non-context tool result holding that fact's
expected value, and reads each flag by a pinned rule: a leak when the call read outside the repository, the scratch
folder and HOME, or a line holding the value is in no file there; otherwise reported (a value the call itself
names is the model's own). The summary lists every flag of the PENpi arms with its tool call. Run over the stored
sessions, this audit finds every session-file read in the table above, the two from a `grep` over the work folder
included (as reads outside), and nothing in the units that read none. Runs from the 0.8.0 bench on are measured with the hole
closed; the 0.8.0 gate runs only on it.

## PENpi-bench `v0.2.0` Protocol (December 2026)

`v0.2.0` evaluates **`PENpi v0.11.1`** (`candidate`, commit `bdc24d3b2be5`, built-in `.pi/extensions/penpi/engine-only.ts`, Penfield memory disabled) against **`Pi v1.10.0`** (`stock` at 200k and `stock-1m` at native 1M, commit `23b38e60d350`) across four standalone matched-length studies on `deepseek/deepseek-v4.1-flash-1017` (`pearl-research/fp4`, thinking `minimal`):

1. **`v3-twostep-r3` (primary study, `n=20`, clean full run, no replacements):**
   - Generated with `node src/taskgen-twostep.ts --seed v3-twostep-r3-0200-h1 --sessions 20 --variant r3 --held-out --out taskset/taskset-v3-twostep-r3-0200-heldout.json` (`sha256: 44c072df70c2…`).
   - Profile `configs/profiles/penpi-0200-v3-twostep-r3.json`, decision `configs/decision-0200-v3-twostep-r3.json` (`sha256: 619a3043b706…`, version 4, `maxVoidFacts: 0`). The clean run executed at `--concurrency 1` (overriding the profile default `2`, permitted by the CLI and applied identically to both arms).
   - **Matched pre/post replant filler schedule:** Both arms run `fixedPreReplantSteps: 34` + `fixedPostReplantSteps: 42` = `76` filler steps (`minFillerEvents: 5`, calibrated to clear `pre>=2`, `post>=3`, and `total>=5` across all 20 modeled sessions at `1.0 / 0.9 / 0.85` scales).
   - **Strict exposure prompts & non-truncation bounds:** File-read steps (`a2`, `a3`, `a6`, `a8`, `a11`) require reading the entire file with the `read` tool and no `offset`/`limit`/pipes/filters; script-run steps (`a1`, `a4`, `a5`, `a7`, `a9-*`, `a10-*`, `a12`, `r1`, `r2-*`, `r3-*`) require verbatim execution with no pipes, filters, or extra commands. `verifyTwostepTaskSet` enforces `< 1,500` lines and `< 40 KB` on every planted file and script output, 0 filler collisions, and target section index `>= 2` so section 0's key-only snippet cannot spill into section 1's pointer header.
   - **Active plant/replant exposure enforcement (`enforcePlantExposure: true`, `src/hard-facts.ts`, `src/unit.ts`):** Immediately after each non-staged plant or replant step, `checkStepExposure()` verifies that step's planted values appeared in a non-context tool result; if missing, the harness sends at most 1 symmetric verbatim follow-up turn (`exposureRetryPrompt()`, recognized by `hardFactRecord` and billed transparently). Staged `nth` steps (`p.stage`) are never retried or re-staged, and `toolGuardSource` blocks `state/` from Pi's in-process file tools. At the end of plant and replant phases—before removing plant files or starting filler—`checkPhaseExposure()` verifies 100% exposure and fails fast (`plant exposure failed: <factId>:<missingRoles>`) on any missing value or `nth` ownership violation. `maxVoidFacts: 0` fails the ship gate and multi-set gate if any valid kept unit contains a void hard fact.
2. **`v3-hard` (secondary recovered study, `n=20`):**
   - Generated with `node src/taskgen-hard.ts --seed v3-hard-0200-heldout --sessions 20 --out taskset/taskset-v3-hard-0200-heldout.json` (`sha256: a196729347b7…`).
   - Profile `configs/profiles/penpi-0200-v3-hard.json`, decision `configs/decision-0200-v3-scaled.json` (`sha256: 166986e8ee42…`), matched `34` pre-replant + `40` post-replant = `74` filler steps (`minFillerEvents: 5`). Tests superseded values (`supersede`), multi-file sibling distractors (`distractor`), and controls (`control`).
3. **Native-window comparison `stock1m` (`n=15`, 3 arms):**
   - Generated with `node src/taskgen.ts --seed penpi-0200-stock1m --sessions 15 --version 2 --disjoint-probes --out taskset/taskset-v2-0200-stock1m.json` (`sha256: fa0626c7ce43…`; version 2 eliminates the `v1` `f05` prompt tip leak).
   - Profile `configs/profiles/penpi-0200-stock1m.json`, decision `configs/decision-0200-stock1m.json` (`sha256: 07d2f4764912…`), `configs/arms-0200.json`: compares `stock` (`Pi v1.10.0` at 200k), `stock-1m` (`Pi v1.10.0` at native `1,048,576` with `allowNoEviction: true`), and `candidate` (`PENpi v0.11.1` at 200k) across matched `35` filler steps. Pairwise contrasts use independent two-arm valid intersections.
4. **Pin-pressure diagnostic (`n=10`):**
   - Generated with `node src/taskgen-pin.ts --seed pin-pressure-0200 --sessions 10 --out taskset/taskset-pin-pressure-0200.json` (`sha256: 4b4d3eae6a61…`).
   - Profile `configs/profiles/penpi-0200-pin-pressure.json`, decision `configs/decision-0200-v3-scaled.json` (`sha256: 166986e8ee42…`), matched `35` filler steps. Plants long user-stated messages (`u01`–`u06`, with 4 mid-session user messages placed during the planting sequence before filler) alongside 4 file/tool observed facts (`f07`–`f10`). `summary.md` reports the `Fact recall by source` table and paired source deltas so user-stated and file/tool results stay separated.

### Standalone study gates vs. legacy multi-set `GATE_SETS`

Each `v0.2.0` study runs as a standalone profile via `node src/cli.ts run --profile configs/profiles/penpi-0200-<study>.json --agent stock=<dir> --agent candidate=<dir> --key-file <file>`, judged by its pinned decision file (`configs/decision-0200-v3-twostep-r3.json` `619a3043…`, `configs/decision-0200-v3-scaled.json` `166986e8…`, or `configs/decision-0200-stock1m.json` `07d2f476…`). The multi-set gate reader (`src/gate.ts`, `cli.ts gate read`) retains `GATE_SETS = ["v2", "v3-hard", "v3-twostep-r2"]` as its legacy default for historical 0.8.0–0.9.0 reproducibility while accepting `v3-twostep-r3` explicitly via `--first v3-twostep-r3=<run> --sets given --decision configs/decision-0200-v3-twostep-r3.json`.

### Pre-execution freeze, `finalize-run`, `attempt-ledger.json`, and diagnostic revisions

- **Committed and frozen before execution:** All four `v0.2.0` profiles, decisions, and tasksets were committed in local git before running and verified via `run.json`'s commit and SHA-256 pins. Because the feature branch was not pushed to a public timestamped registry before execution, `v0.2.0` describes these artifacts as *"committed and frozen before execution"* rather than *"publicly preregistered"*.
- **Resume canonicalization & `finalize-run` (`src/summarize.ts`, `src/run.ts`, `src/cli.ts`):** `summarizeRun(..., { out })` always writes matching `<out>.probes.jsonl` alongside `<out>.md` and `<out>.json`. Clean resume completion and `cli.ts finalize-run <runDir> [--archive-dir <dir>]...` move stale pre-resume root snapshots into `history/pre-resume-<stamp>/`, regenerate canonical root `summary.{md,json}` and `probes.jsonl`, and write `attempt-ledger.json` reconciling `units.jsonl`, final on-disk units, `interrupted-attempts/`, and external archive directories.
- **Provenance boundaries:** Automatic `gateStanding()` and `finalize-run` verify final completeness, pin hashes, and build-tree integrity, but cannot independently prove absence of manual unit replacement between interrupted segments—that requires inspecting `units.jsonl`, `history/`, `attempt-ledger.json`, and the archived invalid attempts directly (all included in `v0.2.0`'s scrubbed release archives). When a run is finalized or re-read on a later harness commit, the **execution commit** (`run.json`'s `benchCommit`) and the **reading/finalization commit** are distinct and documented separately.
- **Timeout-by-cause diagnostic & raw-vs-strict unknown (`src/timeouts.ts`):** When a probe times out with no reply (`s09/q02`), the raw scorer records `unknown: false, answer: undefined` while the strict scorer counts it as a miss (`exact: false, normalized: false`, classified `timed out`). In `v0.2.0`, `probeCause()` in `src/timeouts.ts` was updated so an early-closed HTTP 200 generation carrying a stale `clientAborted` flag followed by a long-running agent-started tool diagnoses accurately as an agent-started tool timeout rather than *"still generating"*, while keeping the frozen timeout-by-cause disposition (`keep pair, score probe as miss`) and preserving the original frozen `summary.{md,json}` untouched.

## What each run writes

Per unit: `result.json` (every metric above, per step and per probe), `events.jsonl` (the RPC event stream),
`engine.log`, `billing.json`, `launch.json`, Pi's session file. Per run: `run.json`, `units.jsonl`, `summary.{md,json}`,
`probes.jsonl` (one line per probe), `attempt-ledger.json` (on resumed/finalized runs, with prior snapshots preserved in
`history/`), and with `cli.ts report`: `report.{md,json}` with the engine-specific
evidence (silent-truncation warnings, token calibration, pin sizes, replayed reasoning, length stops).
