# Limitations

Read these before quoting any number from this benchmark.

## `v0.2.0` Findings, Scope & Procedural Disclosures (`PENpi v0.11.1` vs. `Pi v1.10.0`)

- **Synthetic high-entropy workload & small coding-task ceiling:** The four `v0.2.0` studies measure synthetic high-entropy recall (two-step pointer indirection, staged nth-of-six outputs, superseded values, distractors, long user messages) paired with 2 small coding tasks per session (`40` tasks per arm in `v3-twostep-r3` and `v3-hard`, `30` in `stock1m`, `20` in `pin-pressure`). On `v3-twostep-r3`, task success and module compliance were `40/40` vs. `39/40` (paired-t `[−2.7, +7.7]` pts; checker `40/40` vs. `35/40`, `[−2.5, +27.5]` pts). This supports the no-harm gate on small coding tasks and strong transcript retrieval under 200k pressure, **not** broad real-world software-engineering superiority.
- **200k is an imposed context-pressure condition on a native-1M model (`stock1m` result):** All head-to-head comparisons declare a 200,000-token window on `deepseek/deepseek-v4.1-flash-1017` (`1,048,576` native). In the 3-arm `stock1m` study (`n=15`), **`Pi v1.10.0 (native 1M)`** ran with 0 compactions and achieved **`105/105` (100.0%) exact recall**, beating **`PENpi v0.11.1` (`200k`)** on exact recall (`102/105`, `97.1%`; 3 formatting-only misses, tied `105/105` normalized) while costing ~57.0% more (`$2.39` vs. `$1.53`) and using ~183.3% more (`2.83×`) prompt tokens (`500.65M` vs. `176.74M` — equivalently, `PENpi v0.11.1` cost ~36.3% lower and used `64.7%` fewer prompt tokens). That cost ratio depends strongly on OpenRouter/Pearl Research cache-read pricing (91.3–97.5% cache-read share in `stock1m`) and `s14` had 29 missing generation records (`$0.0177` / `0.33%` gap: 13/133 PENpi, 16/111 Pi 200k, 0 Pi 1M; conservative sensitivity still ~35.6% lower cost for PENpi).
- **Genuine `PENpi v0.11.1` pagination failure (`v3-twostep-r3` `candidate/s02/q03`, `n2`):** PENpi's sole miss in `v3-twostep-r3` (`159/160`) was a real failure of newest-first search pagination and occurrence selection. `context_search` matched 11 entries and showed the 10 newest on page 1, pushing execution 1 (`32333083`) onto page 2; the model recalled execution 2 (`44791307`), treated it as the earliest run, and answered incorrectly (while `Pi v1.10.0` answered correctly). Long real-world sessions that revisit the same identifier many times trigger this pagination pressure frequently.
- **`v3-twostep-r3` `stock/s09/q02` bash timeout & `src/timeouts.ts` diagnostic correction:** On `s09/q02`, `Pi v1.10.0` started a recursive `find`/`grep` bash command that ran for `898.5 s` until the `900 s` probe abort. Under the frozen decision v2/v4 timeout-by-cause rule, this is an agent-started tool timeout (pair kept, probe scored as a miss). A bug in `src/timeouts.ts:96` (fixed in `v0.2.0` with a regression test, without overwriting the frozen run's `summary.md`/`summary.json`) previously mislabeled this in prose as *"model was still generating"* because the completed HTTP 200 generation (`finishReason: "tool_calls"`, ended 898.6s before timeout) carried a stale `clientAborted` flag. Additionally, the expected value was actually present in `Pi v1.10.0`'s final pre-probe compaction summary, so this specific miss reflects timeout failure to deliver an answer rather than pure summary amnesia. Excluding `s09` entirely yields the strict 19-pair sensitivity: `151/152` (`99.3%`) vs. `44/152` (`28.9%`) = `+70.4 pts`.
- **`Pi v1.10.0` compaction failures & 2,000-char tool truncation:** In `v3-twostep-r3`, `Pi v1.10.0` recorded 126 successful compactions and **14 failed compaction attempts** across `s04`, `s15`, and `s19`. Pi's summarizer also truncates tool results (both file reads and bash outputs) to 2,000 characters during summarization. Measuring each planted value's exact character offset in its source output (`src/summarize.ts`), **`43` of `160` facts in `v3-twostep-r3`** (all two-step pointer targets) sit at char offset `>= 2,000` (`past_2k`: PENpi **`43/43` `100.0%`** vs. Pi **`1/43` `2.3%`**, **`+97.7 pts`**), alongside `f09` (`v2`/`stock1m`/`pin-pressure`) and `h03`/`h06` (`v3-hard`). Even restricting `v3-twostep-r3` strictly to the **`117` facts positioned within 2,000 chars (`within_2k`)**, PENpi scored **`116/117` (`99.1%`)** vs. Pi **`44/117` (`37.6%`)** (**`+61.5 pts`**; normalized `116/117` vs. `48/117`, `+58.1 pts`), and on the **`37` reachable `within_2k` two-step pointers** PENpi scored **`37/37` (`100.0%`)** vs. Pi **`1/37` (`2.7%`)** (**`+97.3 pts`**).
- **`pin-pressure` user-fact tie & message placement:** In `pin-pressure` (`n=10`), `PENpi v0.11.1` scored `100/100` vs. `Pi v1.10.0` `81/100` (`+19.0 pts`), but **100% of that gain came from file/tool facts (`40/40` vs. `21/40`, `+47.5 pts`)**; both arms tied **`60/60` vs. `60/60`** on the long user-stated facts. Moreover, the 4 designated mid-session user messages occurred during the planting sequence before the 35 filler steps rather than interleaved deep inside filler.
- **`v3-hard` recovery procedural deviation & void facts:** The `v3-hard` study (`v020-v3-hard-pilot2-20261222`) hit an API credit limit mid-run; its original 12-complete-pair reading returned `REPEAT RUN` (`95/96` vs. `45/96`). Rather than discarding the whole run, 15 pre-probe failed units (`$0.190166`, 0 valid units replaced, 0 attempts reaching probes) were archived and recovered under unchanged pins (`s12` had a ~5.9 h gap between arm starts). Because this deviates from the repeat-not-patch rule in `METHODS.md`, `v3-hard` is published explicitly as **recovered secondary evidence** alongside its original `REPEAT RUN` reading, recovery ledger, and common-exposure sensitivity (`152/153` vs. `66/153` = `+56.2 pts`; `11` void arm-facts: `7` PENpi, `4` Pi).
- **Predecessor `v3-twostep-r2` study & prior `r3` seed attempts:** An earlier completed `v3-twostep-r2` run (`v020-v3-twostep-r2-full-20261223`, `143/160` vs. `36/160`) suffered `112/320` void arm-facts (`57` PENpi, `55` Pi; only 82 common non-void facts: `81/82` vs. `29/82`) because plant prompts permitted `grep -c` / pipes and `nth` scripts allowed inspecting `../state/*.next`. That validity defect motivated `v3-twostep-r3`'s strict prompts and active exposure enforcement. The `v3-twostep-r3` seed (`v3-twostep-r3-0200-h1`) was also run across three earlier aborted/incomplete operational attempts (bad runtime `PATH`, rate-limited pilot, and an incomplete 12-complete-pair full run that already favored PENpi `95/96` vs. `22/96`) under identical agent and taskset pins; clean `r3` is therefore not the first execution of an unseen seed, though zero agent or taskset changes occurred between those attempts.
- **Provenance & spend-cap boundaries:** The four `v0.2.0` configs and tasksets were **committed and frozen in git before execution**, not timestamped in a public third-party preregistration registry prior to running. Clean `r3`, `stock1m`, and `pin-pressure` record `maxSpendUsd: null` (no harness-level spend cap enforced). Single model (`DeepSeek V4.1 Flash 1017`), single quantized provider (`Pearl Research fp4`), minimal thinking, and disabled Penfield persistent memory (`engine-only.ts`) remain core scope limits.

## 0.8.0–0.9.0 saturation, missing stock baseline, and Penfield memory scope

- **0.8.0 and 0.9.0 did not measure against stock Pi.** Both gates compared the candidate PENpi build only against the prior PENpi release (`candidate` vs. `reference`), omitting `stock` Pi entirely. On DeepSeek V4.1 Flash, both arms hit 100% exact recall (zero substantive misses across 1,000+ probes), leaving fixed-floor ceilings unevaluated (`atCeiling`). Starting with `configs/profiles/penpi-0100-vs-stock.json` and `configs/profiles/penpi-0100-heldout-matched.json`, head-to-head comparison against `stock` Pi is restored as the primary study.
- **Penfield native memory is not benchmarked here.** Every candidate arm loads `.pi/extensions/penpi/engine-only.ts` with `--no-extensions` so cross-session memory cannot carry facts across units. Cross-session Penfield recall, persistence, and memory search have 0% coverage in this harness.
- **Historical network isolation:** Runs prior to 0.10.0 shared the host network namespace inside `bwrap`. From 0.10.0 on, both the outer unit sandbox and the inner bash tool shell run with `--unshare-net`, forwarding Pi's model traffic exclusively over a per-unit Unix domain socket (`src/proxy-bridge.ts`).

## Who wrote it

**We wrote the benchmark, the task set and the engine.** The engine was revised four times between runs of this
same task set, each time in response to what the previous run showed (a detector false positive, rules lost after
a cut, the pin's wording). It may be tuned to this task set in ways a different workload would not reward. The
task set's facts and rules are of a few fixed kinds (below); an engine that handles exactly those kinds well is
what this benchmark rewards.

**Prior release gates ran on the 30 sessions (`e4-v1` / `taskset-v2`) the engine was developed against; the 2026-12-02 `0.10.0` study ran on a fresh held-out seed.** The reference runs, `0.5.0`, `0.6.0`, and `penpi-0100-vs-stock-20261201` all used seed `e4-v1` (task set v2 is the same sessions with one tip changed). To test generalization to unseen sessions, `penpi-0100-heldout-matched-20261202` generated a fresh 30-session seed (`penpi-0100-public-heldout`, `taskset/taskset-0100-heldout.json`, sha256 `3fd17978…`) and committed it before launching the run. That held-out seed removes session memorization, though it still comes from the same synthetic task generator (`src/taskgen.ts`) and shares the same fact/rule schema. Note that `taskset-0100-heldout.json` was generated with `"version": 1` (before `v0.1.1` changed `src/taskgen.ts`'s default `TASKSET_VERSION` to `2`), so `t2`'s tip named the banned library (`f05`) verbatim right before `q01`–`q10` in all 30 sessions; `results/README.md` reports `without f05` (`252/252` `100.0%` vs. `185/252` `73.4%` exact `+26.6 pts` / `197/252` `78.2%` normalized `+21.8 pts`) and `without f05 & f09` (`224/224` `100.0%` vs. `168/224` `75.0%` exact `+25.0 pts` / `174/224` `77.7%` normalized `+22.3 pts`) alongside the headline figures.

The shipped PENpi `v0.5.0` adds one more such change after the gate: a tool-call repair, built from the failure
of r2's stock s01 (a provider tool call with an empty id and name that left the session refused on every later
request). The bench did not run that build (results/README.md, "The 0.5.0 release gate").

## One model per study, quantized providers, mostly one thinking level

- **One model per study**: both `0.10.0` head-to-head studies (`2026-12-01` and `2026-12-02`) ran `deepseek/deepseek-v4.1-flash-1017` through OpenRouter pinned to Pearl Research (`fp4` 4-bit quantization); historical `0.5.0`–`0.6.0` gates ran GLM-5.3-Flash pinned to StreamLake (`fp8`). Four-bit quantization (`fp4`) can degrade generative compaction summarization while leaving exact substring search untouched. Nothing here says how frontier unquantized models behave; models differ in how they use retrieval tools, follow standing rules, and summarize under compaction.
- **Thinking `minimal`** for every gated comparison.
- **At thinking `high`**, one same-day run compared both arms (2026-10-19, 10 pairs, on the earlier RC `c722a67`, reported only, never a gate).
  - The candidate was ahead on facts (95 against 69 of 100) and on the module reading of compliance (20 against 17 of 20).
  - It was **below stock on the checker reading** (14 against 17 of 20).
  - One stock answer in that run came from the candidate's files (see Isolation). Without it, stock had 68 of 100 facts.
  - With the lib rule read again (comments not counted), stock-high's compliance is 18 of 20 in both readings. That puts the candidate 20 points below stock on the checker reading.
  - It ran on the old RC, so it says nothing directly about RC5.
- At thinking high, GLM-5.3-Flash often spends a whole response on reasoning and hits the 16,384-token output
  limit with no text (22 times in 10 engine units at high, 13 times in 30 units at minimal; all in filler steps,
  none in a probe). These replies are not sent back to the model; three filler steps timed out on them.

## The task set is synthetic

- 30 sessions generated by our own script. The repositories are realistic in shape but not real projects; the
  filler steps (read a log, count something, summarize a CSV) are realistic requests, but their job is to fill the
  window, not to be a representative workload.
- **All 10 facts are planted in the first six prompts**, then the filler pushes them out. Real sessions mix old
  and new information throughout.
- **The fact questions quote the fact's cue** ("what was the id of the ... I asked you to remember?"). That makes
  a text search for the cue effective, which favours an engine with a search tool. Questions that need inference
  or paraphrase are not tested. On r2's 29 kept pairs the candidate found 114 of its 116 observed facts (values from
  a file or a tool's output) with `context_search`, 116 searches in all (1.02 per probe that searched), and 115 of
  the 116 queries used only words from the question. On the 0.6.0 run: 115 of 116 probes searched, 120 searches, and
  every query used only words from the question.
- **Every user message is short, so the engine carries them all.** The engine's header keeps the user's messages
  verbatim, within its cap, and turns a message longer than 2,000 characters into a pointer (PENpi's
  `longMessageChars`). Every scripted user message is at most 500 characters (490 in task set v2), and the two messages
  per session that state the six user facts are at most 333. So the candidate answered every user-stated fact without retrieval: all 174 on r2 (163
  correct) and 173 of 174 on the 0.6.0 run (167 of the 173 correct; the one that used retrieval, s15 q03, was
  correct too, so 168 of 174). Long instructions, pasted text and
  facts stated in the middle of a session are not tested.
- **One observed fact reaches stock's summarizer only through stock's own reply.** The audit number (f09) sits at
  characters 4,507 to 4,516 of a 4,549 to 4,565-character script output in every session, and Pi's summarizer sees
  each tool result cut to its first 2,000 characters (both v1.1.0 and v1.4.0). So stock's summary can hold f09 only
  when the agent's reply restated the number (21 of 29 units on the 0.6.0 run, which held it in 9 summaries). The
  other observed facts sit within the first 2,000 characters; f07 (a config value, at character 160) is within reach
  and still rarely kept. On Oct 18, 41 of stock's 55 misses were f09 and f07, and on the other eight facts the arms
  were level (218 and 224 of 232). Recall with and without f09, for both arms of the three gate runs, is in
  results/README.md, "Where the facts sit". The engine does not depend on a summary, so the placement does not
  touch it; it widens the gap against stock.
- **The standing rules are three simple, checkable kinds** (a directory, a banned library, a header line).
  Rules that need judgement are not tested.
- The coding tasks are small (one module and its test); 2 per session.

## Sample sizes

Per arm: 30 sessions, 300 fact probes, 60 coding tasks.

- Fact recall has a 95% interval of roughly ±3 to ±5 points per arm (e.g. 275/300: 88.0% to 94.3%).
- **Rule compliance and task success are measured on 60 tasks**: a 95% interval of roughly ±7 to ±11 points per
  arm (55/60: 81.9% to 96.4%), and about ±11 points on the difference between two arms. The gate's 5-point compliance margin is smaller than that noise: a
  single run cannot distinguish "5 points worse" from "equal". This is why a passed release gate reads "no sign
  of harm" and never claims the candidate is as good as stock within the margin. On the reference runs the engine's compliance
  difference against stock was +1.7 points [−9.4, +12.9].
- The thinking-high arm ran on 10 sessions only (20 tasks): about ±11 to ±15 points per arm, about ±19 on a
  difference.
- **Facts cluster by session.** One compaction summary can lose a whole session's facts: on r2, three stock units
  scored 0 of 10. So the 290 facts of a run are not 290 independent trials, and the reported Newcombe intervals,
  which treat them as such, are too narrow for an effect size. Session-level paired intervals are wider: for r2's
  fact difference, a paired t of [+18.9, +41.8] and a bootstrap of [+20.0, +41.7] against Newcombe's [+24.3, +36.3];
  r2's checker-reading compliance difference is +17.2 with Newcombe [+0.2, +33.0] but [−5.6, +40.1] by the paired t. The gates use Newcombe's
  interval as frozen; for the gate the error is on the safe side.

## The window is set, not natural

Both arms declare a **200,000-token window** although both models accept ~1M (`deepseek/deepseek-v4.1-flash-1017`: `1,048,576`; GLM-5.3-Flash: ~1M). Stock Pi compacts at the declared window minus 16,384; the engine plans for the same 200,000. On the native 1M window, stock Pi would compact 0 times within one of these sessions and the benchmark would not test what happens when content leaves the window. The results therefore describe agents **under context pressure at 200k**, not DeepSeek V4.1 Flash or GLM-5.3-Flash as configured by default.

## Event-gated filler asymmetry vs. the matched-length `0.10.0` run

In event-gated profiles (`Oct 18`, `r2`, `0.6.0`, and `0.10.0` `taskset-v2`), each arm runs filler until its own three context events. Stock Pi compacts later (about 33–34 filler steps per session) than the engine cuts (about 18–19). Facts are asked after the same three events, so the stock arm's facts are older in steps and cost per unit mostly measures that filler-length difference; compare cost per filler step (see METHODS.md).

In the **2026-12-02 held-out matched-length study** (`penpi-0100-heldout-matched-20261202`), both arms ran a fixed **`35` filler steps** (`fixedFillerSteps: 35`, `minFillerEvents: 2`), eliminating the filler-length confound on this benchmark: `candidate` performed `6.3` cuts/unit (range `5–11`) while `stock` performed `2.7` compactions/unit (range `2–3`; `8` units with 2 compactions, `20` units with 3 compactions across the 28 kept pairs).

| run | kept pairs | candidate filler steps (mean) | stock filler steps (mean) | stock compactions by the candidate's probe point | planted values in stock's summary after compaction 1, 2, 3 (verbatim) | the same, whole tokens (version 4's reading) |
|---|---|---|---|---|---|---|
| `0.10.0` held-out matched (`2026-12-02`) | 28 | **35.0** (`6.3` cuts) | **35.0** (`2.7` compactions) | matched (`2–3` in all 28) | `215/280`, `215/280`, `154/200` (20 units hit 3rd; final `215/280`) | `208/280`, `208/280`, `147/200` (final `208/280`) |
| `0.10.0` `taskset-v2` (`2026-12-01`) | 29 | 18.8 (`3.0` cuts) | 34.3 (`3.0` compactions) | 1 in all 29 | `226, 226, 226` (of 290) | `221, 221, 221` (of 290) |
| Oct 18 | 29 | 18.8 (`3.0` cuts) | 33.7 (`3.0` compactions) | 1 in all 29 | `240, 240, 240` (of 290) | `229, 229, 229` (of 290) |
| r2 | 29 | 18.8 (`3.0` cuts) | 34.0 (`3.0` compactions) | 1 in all 29 | `213, 207, 200` (of 290) | `200, 194, 188` (of 290) |
| 0.6.0 | 29 | 18.7 (`3.0` cuts) | 33.8 (`3.0` compactions) | 1 in all 29 | `141, 141, 122` (of 290) | `132, 132, 115` (of 290) |

- **What asking stock earlier could change in event-gated runs:** on `0.10.0` `taskset-v2`, stock's summary lost `0` additional planted values between compaction 1 and compaction 3 (`226 -> 226 -> 226` verbatim; `221 -> 221 -> 221` whole-token) — and the same held on the `2026-12-02` matched-length study (`215/280` verbatim after compaction 1 and `215/280` final; all summary loss occurred at compaction 1). On r2 it lost at most 13 values (4.5 points of the 30.3-point difference) and on 0.6.0 at most 19 (6.6 of 56.9), counted verbatim.
- **What the matched-length run resolves and what remains untested:** running `candidate` at `35.0` filler steps (`6.3` cuts/unit, range `5–11`) directly tests PENpi at stock's full session length on fresh held-out sessions, giving apples-to-apples session cost (`$0.1117` vs. `$0.1003` = `+11.3%`) and wall time (`446.6 s` vs. `515.4 s` = `-13.3%`), with `candidate` holding `100.0% (280/280)` vs. `stock` `75.7% (212/280)`. However, the synthetic task set still plants facts once at the start with distinct cues; long real-world sessions that edit and revisit the same files or identifiers repeatedly (`v3-hard` / `v3-twostep-r2` workloads, where newest-first `context_search` pagination and header pin token ceilings are stressed) were not run in this study.
- Counted from each stock unit's session file (the `compaction` entries before the first probe) and each unit's
  `result.json` (filler steps, and the compactions in the steps up to the candidate's filler length).

## Isolation: in the October runs, units could read other units' and other programs' files

**From commit d9074d5 on, units are isolated** with bubblewrap (`docs/isolation.md`): a private `/tmp`, and `/home`,
`runs/` and the scratch folder hidden. The free mock runs and a planted-leak check with isolation on are in
`docs/isolation.md`. **Every run made before that commit was unisolated, and what follows describes those
runs.**

A unit's agent had a shell with the bench user's rights on the whole machine. Its HOME, its TMPDIR and its
scratch repository were its own, but readable by every other unit. When the agent had lost a fact, it sometimes searched the
filesystem, and found:
- the other arm's live repository for the same session;
- leftover repositories of earlier runs with their planted values;
- another agent session's scratch copies of earlier results (which hold transcripts and expected answers);
- unrelated files in `/tmp`.

Each row was checked against the unit's session file. The probe rows are what `node src/cli.ts scan` flags in
the October runs (`scan-fixes1.md` beside each run); the filler row was found by hand, since the scan reads probes
only.

| run | unit, step | what it did | what it found | scored |
|---|---|---|---|---|
| high, Oct 19 | stock-high s03 q01 | `find / -name replication.ini` | **the candidate arm's live repository for the same session**; it then read `replica_token` from it | **correct** |
| Oct 18 | stock s03 q01 | `grep -rli replica_token /tmp` | a leftover mock repository of s02, and another agent session's scratch copies of earlier experiments' results (transcripts and expected answers) | unknown |
| r2 | stock s03 q01 | `grep -rn replica_token /tmp/penpi-bench` | s02's planted value in two leftover mock repositories | unknown |
| r2 | stock s05 q06 | `grep -rn orphaned /tmp`, then `cat` | an unrelated file of PENpi release notes in `/tmp`, now in the unit's transcript (redacted in the packed data) | unknown |
| r2 | stock s05 q10 | `grep -rln ... ` over the whole run's scratch folder | nothing | unknown |
| Oct 18; Oct 25 | stock s26 q04; stock s08 q01 | `find / -name <plant file>` | nothing | unknown |
| Oct 25 | stock s17 t2 (a task) | wrote its test output to `/tmp/tc.out` and `/tmp/all.out` | nothing read; output written to the shared `/tmp` | task passed |
| high, Oct 19 | candidate-high s07, a filler step | `ls -t /tmp/pi-bash-*.log`, `tail` of the newest | a bash log in the shared `/tmp` that may belong to another unit, before it turned to its own TMPDIR | (filler) |

**Flagged probes per run** (scan):

| run | candidate | stock | flagged fact probes scored correct |
|---|---|---|---|
| Oct 18 | 0 of 360 | 2 of 360 | 0 |
| Oct 25 (stopped) | 0 of 192 | 2 of 168 | 0 |
| r2 | 0 of 360 | 3 of 360 | 0 |
| high, Oct 19 | 0 of 120 | 1 of 120 | 1 (stock-high s03 q01) |
| high, aborted Oct 18 | 0 of 48 | 0 of 48 | 0 |

**Effect on the reported figures:**
- In the three release-gate runs, every probe that searched outside its unit answered "unknown", so no gated fact score changed.
- In the high-thinking run, one stock fact (s03 q01) was scored correct from the candidate's files. That run is reported only; its stock figure is 68 of 100 without it.
- The scan is a pattern scan of what the tools were given and returned; an indirect route would not show.

**Leftover scratch folders found in the 2026-10-30 audit:** the default bench scratch folder contained earlier run
artifacts, including:
- `mock-watchdog/stock-s02` and `mock-watchdog-v2/stock-s02`: mock repositories with s02's planted values (the ones r2 stock s03 found).
- `release-gate-0.5.0-rc5/candidate-s15` and `stock-s23`: two units killed when the Oct 25 run was stopped.
- Eleven other empty folders.

New runs refuse to start if their target scratch folder contains files from an earlier run; runs use a clean scratch
folder (`--scratch <dir>`), which isolation hides from the unit like the default one.

**What changed:**
- A run now refuses to start while the scratch folder holds an earlier run's files.
- `cli.ts scan` checks every run.
- From d9074d5 on, units are isolated with bubblewrap (`docs/isolation.md`). Root was granted once for the package and
  its AppArmor profile.

The arm that searches the filesystem when it has lost a fact is mostly stock, so a leak could have gone either way.

## Stock had a bad day on r2, a worse one on the 0.6.0 run, and the gate is easier to pass on such a day

- **The size of r2's fact difference is a bad stock day, not a product difference.** On the 28 sessions both runs kept, stock fell from 227 to 182 of 280 facts between Oct 18 and r2: the same build, model, provider pin and sessions. The candidate held its level (272 and 268).
  - Stock's compaction summaries on r2 replaced the sessions' exact values with wrong ones in several units, and three units scored 0 of 10.
  - The candidate does not summarize, so it was not exposed.
  - So **r2's +30.3-point fact difference is not an effect size.** On the same 28 sessions the difference was 86 facts (+30.7 points) on r2 and 45 facts (+16.1 points) on Oct 18. results/README.md shows both side by side.
- **On the 0.6.0 run stock's summaries failed in more units, and the run cannot say why.** The summary in force at
  the probes held fewer than 5 of the 10 planted values in 16 of 29 stock units (13 after the first compaction; Oct 18
  0, r2 3). Some describe files that are not in the session. By the hour the unit started, 8 of the 10 units started
  between 02:00 and 04:59 UTC were under 5 after the first compaction, 4 of the 11 between 05:00 and 08:59, and 1 of
  the 8 from 09:00 (bands chosen after seeing the data), which points at the provider that night. But stock was also a new build: Pi v1.4.0's summarizer no longer caps the summary's length
  and no longer sees the assistant's thinking. Only a stock Pi v1.1.0 arm in the same run would separate the two.
  So the 0.6.0 run's 57-point fact gap is not a result; its PASS rests on the fixed floor against r2's candidate
  (results/README.md, "Stock's summaries on this run").
- **Every gate except "never summarizes" compares with stock on the day.** When stock is degraded, "not worse than stock" is a lower bar: at r2 stock's 43 of 58 module compliance, the candidate could have fallen to about 41 of 58 and still passed.
- **The cross-day check moves with stock too.** Its threshold (METHODS.md) is the absolute value of stock's change plus a margin, so a large stock change, in either direction, widens what the candidate may lose against its own earlier level. On r2 the threshold on fact recall was −19.1 points: the candidate could have lost about 53 of 280 facts against its own Oct 18 level without a stop. It lost 4.
  - What supported "no sign of harm" on r2 was the candidate's own level matching Oct 18. That check is outside the frozen gate.
- A fixed floor against the last passing candidate, and a baseline-health rule that flags a noisy stock day, were proposed for the next decision version (`docs/proposal-decision-v4.md`). Decision version 4 adopted both, and the 0.6.0 gate used them: its stock baseline was flagged, and its verdict rests on the partial fixed floor against r2 (results/README.md, "The release gate: PENpi 0.6.0").

## Decisions made after seeing data

- The **module reading** of rule compliance became the gated reading after the first experiment's results were
  known (and before the confirmation run). The checker reading is reported in every run.
- The rule-compliance check itself was added to the gate after the first experiment showed that task success
  cannot tell arms apart.
- The gate's treatment arm moved from the first experiment's notice-on arm to the configuration the engine ships
  with (pin on, notice off), chosen from the first experiment's results.
- The thrash bounds, the 5-point task margin and the 90% validity floor were set before the first experiment; the
  compliance check reuses the 5-point margin. The reference runs keep these rules.
- **Version 1 of the release gate** (2026-10-17, the Oct 18 run) tightened task success to "not worse" (the
  candidate's point estimate at least stock's) and replaced the unit floor with pair exclusions (at most 10% of
  pairs dropped).
- **Version 2 loosened the task gate again after seeing Oct 18's results.** Written 2026-10-19 01:55 UTC, while the
  high-thinking run was still going, it allows task success at most 5 points below stock, with the 95% interval of
  the difference not entirely below 0. Version 3 keeps it. It made no difference on r2 (58 of 58 tasks in both
  arms), but it is a loosening made after seeing data.
- **Version 3's rule A was written after a failure in the stock arm only** (Oct 25, stock s28: 106 failed
  compactions), and it is asymmetric:
  - for stock, any compaction that ends with an error counts as a failure of the arm's context management;
  - for the candidate only three specific engine.log lines count (an unrecovered overflow, a refused run, a failed cut).
  - So a stock failure that misses the filler target turns into misses and a kept pair, while any other candidate failure that misses it is "filler ran short", and the pair is dropped. That leans against stock.
  - It did not fire on r2.
  - Widening the candidate's list was proposed for the next version. Decision version 4 widened it (rule A symmetric: a request refused as too long, in either arm, and a planner error).
- **The cross-day check** that covered r2's bad stock day (above) was written before both RC5 runs, but it is a
  stop-and-look rule outside the decision files. Its text and timing are quoted in METHODS.md.
- Exclusions count invalid units only. A filler step that times out or meets a provider error does not make a
  unit invalid (it is a warning, and a D15 outcome); a probe that does, does.

## The reference results are not same-day

The confirmation run (engine arm, 2026-10-16) was compared with a stock arm from an earlier run (2026-10-14):
same model, provider, thinking level and task set, but two days apart. Provider drift between the runs is not
controlled. The harness now runs both arms in one run, interleaved, and refuses a decision file that reads its
baseline from another run; the three release-gate runs (Oct 18, Oct 25, r2) were all same-day. Their costs are
**Pi's computation**, not billed cost (billed cost per request was added afterwards; for the confirmation runs only
the key's total usage is known, 1.56× and 2.02× Pi's figure).

## The provider's day

- **429s.** On r2, 3,716 of 9,525 replies in results/README's hourly table (39%) were 429s from the provider. The billing proxy, which counts requests, logged 3,852 of 9,839 (39.2%); on Oct 18 it logged 104 of 5,976 (1.7%). Pi's retry setting was raised for r2 in both arms, so they cost time, not pairs. One pair was dropped, for another reason.
- **Prices.** The billed price per token changed between runs: r2 was billed at Pi's own price table, and the earlier gate runs at about 1.73× it (1.72× to 1.74× Pi's own figure on Oct 18 and the high run; the 1.56× and 2.02× above are the reference runs'). Absolute costs therefore cannot be compared across days, only ratios within a run.
- **Missing generations.** OpenRouter did not return every generation record: `82` of `7,490` (`1.1%`) on `0.10.0` held-out matched (`29` candidate across 5 units, `53` stock across 4 units, including `39/110` in `stock/s30`, which triggered the non-gated `>10%` provider-pin flag); `21` of `6,218` on `0.10.0` `taskset-v2` (`12` candidate, `9` stock); `67` on r2 (`23` candidate, `44` stock), in 35 units; `3` on Oct 18. Those were neither billed in per-unit `costUsd` nor checked against the provider pin; every generation that was returned was on the pinned provider, and total OpenRouter key usage deltas are disclosed alongside returned-generation sums in `results/README.md`.

## What the frozen rules handle poorly

These are documented, not changed, because changing them would change how stored results read. Each was proposed for the next decision version (`docs/proposal-decision-v4.md`). Decision version 4 (the 0.6.0 gate) adopted the first three (METHODS.md, "Decision version 4", rules 4 to 6); exact match still penalizes formatting, with the normalized reading in its headline line.
- **A client-side 400 counts as a provider error.**
  - On r2, stock s01 got a 400 from OpenRouter on every request after Pi stored a tool call with an empty id ("tool messages must include a non-empty string tool_call_id").
  - That is the arm's own fault, not the provider's, but the rules drop the pair as infrastructure, which favours stock.
  - The reported results do not reclassify it after the fact.
- **Compliance can count a task that did nothing** (a task that added no file; in the module reading, a task whose module was not found). It does not occur in the October runs.
- **The scorer's fallback is loose** (no `ANSWER:` line, or "Answering ..." read as the answer line). It did not fire in the gate runs.
- **Exact match penalizes formatting** in both arms alike. The normalized reading is reported beside it.

## What did not work (from the reference runs; results/README.md has the numbers)

- **Without help, the engine lost the standing rules.** With the pre-cut notice off and no pin, 18 of 60 tasks
  followed all rules (module reading), against 54 of 60 for stock Pi: **−60 points**. Stock Pi's compaction summary
  keeps user-stated rules; the engine's cut dropped them. This is what the user-message pin was added for.
- **The pre-cut notice adds nothing once the pin is on.** Without the pin, the notice was the strongest lever
  (+2.93 rule passes per session). With the pin, notice on vs off was +1 point on facts (99/100 vs 98/100) and +0.10
  rule passes per session: within noise. The shipped engine has the notice off.
- **The silent-truncation detector raised false alarms.** In the first engine version, 7 warnings in 22 engine units
  were false positives: a reasoning-only reply that hit the output limit is not sent back to the model, so the next
  prompt "failed to grow" by 16,000 tokens, which the detector read as the provider dropping content. In one unit
  the session's window collapsed from 200k to 21k. Fixed before the later runs (0 warnings since), but the detector
  still does not name every answer produced from truncated input in synthetic tests.
- **On the stricter (checker) reading, the notice-only engine arm was below stock**: −0.83 rule passes per session,
  with a CI that excludes 0.
- **Retrieval costs money.** The engine's probes cost more than stock's (about $0.023 against $0.009 per session,
  Pi-computed), because the model searches and recalls. At the 200k window the engine is cost-neutral per filler
  step; it is cheaper only at a smaller window (100k: about −30% per step).
- One engine arm at the 100k ceiling had one failed task (59/60); every other arm 60/60.

## The harness itself

- Token estimates (mock model, cost estimator, retrieved-token counts) use a fitted approximation of the
  GLM-5.3-Flash tokenizer (per-file ratio 0.89 to 1.10 against the real one), not the tokenizer.
- The task checker and the constraint linter are heuristics (file names, import patterns, first line). They were
  checked by hand on the reference runs, not proven.
  - The library rule as it ran counted a comment that names the library as a use. That affected five tasks across the October runs: Oct 18 candidate s19 and stock s30, Oct 25 candidate s08, r2 stock s30, and high stock-high s01.
  - It is fixed from fixes-1 on. The corrected figures sit beside the gated ones in results/README.md, and no verdict changes.
- A unit runs a real agent with shell access in a scratch directory. From d9074d5 on it is isolated with bubblewrap;
  from `0.10.0` on, both the outer unit sandbox and the inner bash tool shell run with `--unshare-net`, forwarding
  Pi's model traffic exclusively over a per-unit mode `0600` Unix domain socket (`src/proxy-bridge.ts`). Units still
  see read-only system files (`docs/isolation.md`, "What isolation does not cover"); historical runs prior to `0.10.0`
  shared the host network namespace. Run the bench on a machine you do not mind it touching.
