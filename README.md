# PENpi-bench

A benchmark for coding agents under context pressure. It runs long, scripted coding sessions that force the
agent's context to be cut or compacted several times, then asks what the agent still knows and checks whether it
still follows the rules it was given at the start. It compares two **agent builds**, session by session, in one
run, with the same model and provider, and reports what each arm was billed: **stock** (upstream Pi with its
built-in compaction) and the **candidate** (a PENpi release candidate with its built-in context engine, on its
shipping defaults, with PENpi's memory off: the bench measures the context engine). For prototype work it can also load an engine file into the stock build.

- **What is measured, and how**: [METHODS.md](METHODS.md)
- **What the results do not show**: [LIMITATIONS.md](LIMITATIONS.md)
- **What "stock" means, and every setting the harness changes**: [docs/BASELINE.md](docs/BASELINE.md)
- **Results and raw data**: [results/README.md](results/README.md) · [`v0.1.0` study tarballs & `SHA256SUMS`](https://github.com/penfieldlabs/PENpi-bench/releases/tag/v0.1.0)

## Headline Results — PENpi 0.10.0 vs. Stock Pi v1.6.0

Primary study: **`penpi-0100-heldout-matched-20261202`** (`2026-12-02`) — fresh pre-registered 30-session held-out seed (`penpi-0100-public-heldout`, [taskset/taskset-0100-heldout.json](taskset/taskset-0100-heldout.json)), **matched `35.0` vs. `35.0` filler steps in both arms**, `deepseek/deepseek-v4.1-flash-1017` (Pearl Research `fp4`), declared `200k` context window on a `1M`-native model, `engine-only.ts` with Penfield memory disabled, `$6.8817` total OpenRouter spend.
**Ship Gate Verdict ([configs/decision-0100-heldout.json](configs/decision-0100-heldout.json)):** **`PASS: no sign of harm`** on **28 of 30 kept pairs** (`NOISY BASELINE` clean `0/28`; all 30 pairs including the 2 dropped stock-isolation pairs: `300/300` vs. `220/300`).

| Metric (28 kept pairs; matched `35.0` vs. `35.0` steps) | PENpi `0.10.0` (`candidate`) | Stock Pi `v1.6.0` (`stock`) | Difference (95% CI) |
|---|---|---|---|
| **Fact recall, exact (gated)** | **100.0%** (`280/280`) | 75.7% (`212/280`) | **+24.3 pts** (paired t `[+20.4, +28.2]`, bootstrap `[+20.7, +27.9]`, Newcombe `[+19.4, +29.6]`) |
| **Fact recall, normalized (reported)** | **100.0%** (`280/280`) | 80.4% (`225/280`) | **+19.6 pts** (paired t `[+15.9, +23.4]`, bootstrap `[+16.1, +23.2]`) |
| **Without `f09`** *(removes Pi 2k-char tool truncation)* | **100.0%** (`252/252`) | 77.4% (`195/252`) exact / 80.2% norm | **+22.6 pts** exact / **+19.8 pts** norm |
| **Observed file/tool facts (`f07`–`f10`)** | **100.0%** (`112/112`) | 40.2% (`45/112`) exact / 50.9% norm | **+59.8 pts** exact / **+49.1 pts** norm |
| **User-stated facts (`f01`–`f06`)** | **100.0%** (`168/168`) | 99.4% (`167/168`) exact / 100.0% norm | +0.6 pts exact / +0.0 pts norm |
| **Task success** | **100.0%** (`56/56`) | 100.0% (`56/56`) | +0.0 pts (`[-6.4, +6.4]`) |
| **Rule compliance (module & checker)** | **100.0%** (`56/56`) | 100.0% (`56/56`) | +0.0 pts (`[-6.4, +6.4]`) |
| **Context events (all 30 units)** | **6.3 cuts/unit**, **0** compactions, **0** summaries, **0** warnings | 2.7 compactions/unit (`81` compactions, `154` summary calls) | Zero summarization |
| **Matched-length billed cost / unit** | `$0.1117` (`$0.00277`/filler step) | `$0.1003` (`$0.00253`/filler step; `6.1%` summaries) | **+11.3%** (`1.11×`) billed / **+10.3%** Pi-computed / **+9.3%**/step |
| **Matched-length wall time / unit** | **446.6 s** (`9.5 s`/filler step) | 515.4 s (`11.4 s`/filler step) | **−13.3% faster** |

<details>
<summary><strong>Other studies & historical release gates (2026-12-01 taskset-v2, 0.6.0, 0.5.0)</strong></summary>

- **PENpi 0.10.0 vs. stock Pi v1.6.0 `taskset-v2` study (`penpi-0100-vs-stock-20261201`, 2026-12-01): `PASS: no sign of harm`** under [configs/decision-0100.json](configs/decision-0100.json) on 29 of 30 kept pairs (`deepseek/deepseek-v4.1-flash-1017`, Pearl Research `fp4`, declared `200k` budget, `engine-only.ts`, `$5.0111` OpenRouter spend, `NOISY BASELINE` clean `0/29`):
  - **Fact recall:** exact **99.7% (289/290)** vs. **76.9% (223/290)** (**+22.8 pts**, paired t `[+18.6, +26.9]`, bootstrap `[+19.0, +26.6]`); normalized **99.7%** vs. **80.3%** (**+19.3 pts**; `290/290` / `+19.7 pts` under post-fix `lib` normalizer); without `f09` **99.6% (260/261)** vs. **81.6% (213/261)** (**+18.0 pts**); observed `f07`–`f10` **100.0% (116/116)** vs. **42.2% (49/116)**.
  - **Tasks, compliance & zero summarization:** `candidate` **100.0% (58/58)** task success, module & checker compliance vs. `stock` **100.0% (58/58)** task success & module compliance, **96.6% (56/58)** checker compliance; `0` compactions/summaries/warnings across all 30 candidate units (`stock`: 90 compactions, 176 summary calls).
  - **Cost (per filler step):** `candidate` cost **+15.4% more per filler step** (`$0.0030` vs. `$0.0026`/step); per-unit cost (`$0.0684` vs. `$0.0978`) reflects the `18.8` vs. `34.3` filler-step asymmetry addressed directly by the matched-length study above.
- **The 0.6.0 release gate (2026-11-05): PASS for the PENpi 0.6.0 candidate `d4a644b96`, "no sign of harm (NOISY BASELINE)"**, under decision version 4, on 29 of 30 pairs. **The PASS rests on the candidate holding r2's level, not on the gap against stock:**
  - **Stock's baseline was flagged as noisy:** in 16 of 29 stock units the compaction summary in force at the probes held fewer than 5 of the 10 planted values. A flagged run needs the fixed floor against r2's candidate.
  - **The fixed floor passed, with no room on compliance:** t1 tasks following all rules 27 of 29 against r2's 28 of 29 (3.4 points below; 5 allowed). 27 is the minimum: 26 of 29 would have been 6.9 points below and failed. Facts had room: 255 of 261 against r2's 256, where 249 would still have passed.
  - Against stock Pi v1.4.0 on the day: fact recall 280 of 290 against 115, tasks 58 of 58 in each arm, module compliance 55 of 58 against 28 of 58, 0 summarization in the candidate. **The 57-point fact gap is not a result:** stock's summaries failed on this run ([results/README.md](results/README.md), "Stock's summaries on this run"), and two causes the run cannot separate are named there.
- **The 0.5.0 release gate (r2, 2026-10-26): PASS for PENpi RC5 `b5211ed48`, "no sign of harm"**, under decision version 3, on 29 of 30 pairs:
  - fact recall 278 of 290 against stock's 190;
  - tasks 58 of 58 in each arm;
  - module compliance 56 of 58 against 43 of 58;
  - 0 summarization in the candidate, with every one of stock's 314 unmatched requests accounted for (each carried Pi's summarization prompt);
  - cost-neutral per filler step, not a saving.
- **The size of r2's fact difference is a bad day for stock, not an effect size.** On the 28 sessions both runs kept, the candidate held its level (268 of 280 against 272 on 2026-10-18), while stock fell from 227 to 182. The difference was +30.7 points on r2 and +16.1 on Oct 18, on the same sessions. Every gate but "never summarizes" compares with stock on the day; see [LIMITATIONS.md](LIMITATIONS.md).
- **The shipped `v0.5.0` (`017b9aa7`) is RC5 plus a tool-call repair the bench did not run.** The repair acts only on tool calls with an empty name or id and on results with an empty id. There are none in any candidate session of the October runs, so on these sessions the repair has nothing to act on ([results/README.md](results/README.md), "The 0.5.0 release gate").

</details>

**Four caveats belong with every headline number above** ([LIMITATIONS.md](LIMITATIONS.md) has the detail):
- **One fact in ten reaches stock's summarizer only through stock's own reply.** The audit number (f09) sits at characters 4,507 to 4,516 of its 4,549 to 4,565-character tool output in every session, and Pi's summarizer keeps the first 2,000 characters of each tool result. So stock's summary can hold f09 only when the agent's reply restated it. Recall without f09 (exact), candidate against stock: **0.10.0 held-out matched `252` of `252` against `195` (`+22.6 pts`)**; **0.10.0 `taskset-v2` `260` of `261` against `213` (`+18.0 pts`)**; 0.6.0 `252` against `108`; r2 `249` against `177`; Oct 18 `253` against `226` ([results/README.md](results/README.md), "Where the facts sit").
- **Session length asymmetry in event-gated runs vs. the matched-length held-out run.** In the historical event-gated runs (`Oct 18`, `r2`, `0.6.0`, and `0.10.0` `taskset-v2`), each arm ran filler until its own three context events: `candidate` reached 3 cuts in `18.7–18.8` filler steps, while `stock` reached 3 compactions in `33.7–34.3`. In every kept pair of those runs, stock had compacted at least once by the candidate's probe point, and stock's summaries lost little or nothing between compactions 1 and 3 (`0.10.0` `taskset-v2`: `226, 226, 226` verbatim of `290`). The **2026-12-02 held-out matched-length study** (`fixedFillerSteps: 35`) removes that asymmetry on a fresh seed: both arms run **`35.0` filler steps**, `candidate` performs **`6.3` cuts/unit** (range `5–11`) vs. `stock` **`2.7` compactions/unit** (summary-held values `215/280` after compaction 1, `215/280` after compaction 2, `154/200` in the 20 units reaching compaction 3), and `candidate` holds **`100.0% (280/280)`** vs. `stock` **`75.7% (212/280)`** (`+24.3 pts`) at `+11.3%` session cost and `-13.3%` wall time. The synthetic task generator and single-occurrence fact cues remain the same; repeated-key real-world workloads remain outside this study.
- **Stock compacts only because the window is declared at 200,000 tokens.** Both DeepSeek V4.1 Flash (`1,048,576` native) and GLM-5.3-Flash (~1M native) accept ~1M tokens. On their real windows stock Pi would compact 0 times in sessions this long, so the comparison is of the two arms under a forced 200k context budget (and `fp4`/`fp8` quantization), not of stock Pi as configured by default ([docs/BASELINE.md](docs/BASELINE.md)).
- **The candidate is PENpi's context engine alone.** Its units offer the model seven tools: Pi's `read`, `bash`, `edit` and `write`, and the engine's `context_search`, `context_recall` and `context_notes`. They load no memory layer. The shipped PENpi adds Penfield's memory (its tools through MCP, its memory instructions and recalled memory in the prompt) and `search_transcript`. The gate never sees them.

Everything is scored automatically from files and replies; no model judges another model.

## Quick start: mock mode (free)

Mock mode runs the whole harness against a local mock model. No key, nothing billed. It needs Node.js 22.19 or
later, git, and a built checkout of the agent:

```sh
scripts/build-pi.sh ../pi 1.6.0   # Pi v1.6.0 at faac58588 (the 0.10.0 stock), with the release's own model data, built offline

npm ci
scripts/mock.sh --pi ../pi --arms stock                     # stock arm only
scripts/mock.sh --pi ../pi --engine path/to/context-engine.ts   # both arms
```

The summary is in `runs/mock-<time>/summary.md`. The mock's numbers say nothing about real models; they show that
the plumbing works, including the billed-cost path (the mock answers OpenRouter's generation lookup).

## A real run

```sh
P=configs/profiles/penpi-0100-vs-stock.json
node src/cli.ts build --profile $P --out ../builds --source candidate=../PENpi   # both agents from fresh clones of their pins, in bwrap
B="--agent stock=../builds/stock-faac585884ae --agent candidate=../builds/candidate-<commit>"
node src/cli.ts check --profile $P $B                        # checks every pin and the sandbox; starts nothing
node src/cli.ts estimate --profile $P                        # expected cost and time
npm run bench -- $B --key-file ~/.openrouter-key
```

The key is never in the harness's environment (fixes-3): `--key-file` names a file of yours with mode 0600 holding
the key (or one `NAME=value` line), or `--key-stdin` reads it; a run refuses to start with the key in its environment.
The file may lie anywhere: every sandbox the run builds replaces it with an empty one (fixes-4). It must be the file
itself, with one link: a symlink or a second hard link is refused.
Each unit's billing proxy holds it (bridged into the `--unshare-net` sandbox via a mode `0600` Unix domain socket)
and the agent sees a placeholder of its own. Run as an ordinary user: the bench refuses to run as root
([docs/isolation.md](docs/isolation.md)). When a decision file uses a fixed-floor reference against an earlier run, pass
`--reference-runs <dir>`; units get it hidden.

`npm run bench` (and default `npm run check` / `npm run estimate`) uses the `0.10.0` `taskset-v2` profile
(`configs/profiles/penpi-0100-vs-stock.json`); the fresh held-out matched-length study (`fixedFillerSteps: 35`,
`taskset/taskset-0100-heldout.json`, `configs/decision-0100-heldout.json`, candidate `d4668bf9343b`) lives in
`configs/profiles/penpi-0100-heldout-matched.json`. Both compare stock = upstream Pi v1.6.0 (`faac585884ae`, the commit
PENpi 0.10.0 is based on) against candidate = PENpi 0.10.0 across 30 interleaved pairs on
`deepseek/deepseek-v4.1-flash-1017` via OpenRouter pinned to Pearl Research (`fp4`), thinking minimal, in a seeded
random order. Every unit records the commits of both builds and the one it ran. Their decision rules
(`configs/decision-0100.json` and `configs/decision-0100-heldout.json`, version 4, [METHODS.md](METHODS.md)) are pinned by sha256 in
each profile before the run. Historical profiles (`release-gate-060.json`, `release-gate.json`, `release-gate-high.json`,
and `configs/archive/profiles/`) are kept for reference. Every gate must hold over the kept pairs, more than 10% of pairs
dropped means the run is repeated, and a pass reads "PASS: no sign of harm". A run refuses to start unless:

- this repository is a clean checkout and the profile, arms, models, decision rules and task set are committed
  (pre-registration: the rules are fixed before the run, and `run.json` records the commit);
- each agent checkout is at its pinned commit (`agents.stock.commit`, `agents.candidate.commit`), with no tracked
  file modified, and (from fixes-2) is a bench build of that commit, unchanged since (`node src/cli.ts build`);
- the run is paid when its models file bills through a remote upstream, whatever the profile's `paid` says (fixes-2);
- an engine file, if an arm loads one (prototype work), has the pinned sha256 (`engine.sha256`);
- the task set has the pinned sha256, and lies inside this checkout (units get it hidden);
- the decision file has the pinned sha256 (`decisionSha256`);
- bwrap can build the units' sandboxes, and the bench does not run as root (fixes-3);
- the key comes from `--key-file` or `--key-stdin`, not the environment (fixes-3).

In `release-gate.json`, `agents.candidate.commit` is `b5211ed` (the 0.5.0 RC5 that r2 ran). A new gate's profile has
it `null` until its release candidate exists (`release-gate-060.json`); set it, commit, then run. A full
release-gate run is 60 units. On r2 a unit took 27 minutes (candidate) and 38 minutes (stock) on average. It was
billed $0.094 (candidate) and $0.137 (stock) on average, about $6.94 for the run. The billed price per token changed
between runs ([METHODS.md](METHODS.md), "Cost"), so absolute costs from different days do not compare; ratios within a run do.

An engine arm at thinking high needs a stock arm at high in the same run (`stock-high` with `engine-high`);
arms at different thinking levels are never compared.

Afterwards: `node src/cli.ts report <run>` writes the engine-specific evidence (`report.md`), and
`node src/cli.ts rebuild <run>` recomputes every summary and report from the raw data.

## What is pinned

| input | where | checked |
|---|---|---|
| agent builds (stock, candidate) | `agents.<name>.commit` in the profile; checkouts given with `--agent <name>=<dir>` | before the run: checkout HEAD, no modified tracked file; both commits recorded in every unit |
| engine file (prototype work only) | `engine.sha256` in the profile, file given with `--engine` | before the run, before every unit, after every unit |
| model and provider | `configs/models.openrouter-deepseek-pearl-research-fp4.json`: `deepseek/deepseek-v4.1-flash-1017`, `pearl-research/fp4`, no fallbacks (historical 0.5.0–0.6.0 gates used `configs/models.openrouter-glm.json`: `z-ai/glm-5.3-flash`, `streamlake/fp8`) | on every billed generation OpenRouter returned: the record names the serving provider and endpoint; any other makes the unit invalid. Generations it did not return cannot be checked; the summary counts them |
| task set | `taskset.sha256` in the profile (`3fd17978...` for `taskset-0100-heldout.json`; `248c8f09...` for task set v2) | before the run |
| decision rules | the profile's decision file (`0.10.0` held-out: `configs/decision-0100-heldout.json`, sha256 `bf1ad971...`; `0.10.0` v2: `configs/decision-0100.json`, sha256 `cfd387f3...`), committed, with its sha256 pinned in the profile; the code that applies the rules is pinned by the bench commit | before a paid run (clean, committed checkout); both are in `run.json` |
| tokenizer the token estimates were fitted to | `tokenizer` in the profile when set (historical GLM profiles pinned `zai-org/GLM-5.3-Flash`; `0.10.0` uses local `o200k_base` BPE + EMA ratio) | recorded |
| unit order | `orderSeed` in the profile | recorded in `run.json` |

## Layout

| path | what |
|---|---|
| `src/cli.ts` | command line: `run`, `check`, `estimate`, `summarize`, `report`, `rebuild`, `gate`, `pack` |
| `src/run.ts`, `src/order.ts`, `src/prereg.ts` | a run: pins and pre-registration, the interleaved order, the worker pool |
| `src/unit.ts`, `src/rpc.ts`, `src/collector.ts` | one unit: a fresh agent over RPC in a fresh scratch repo; the event stream into metrics |
| `src/proxy.ts`, `src/proxy-bridge.ts`, `src/billing.ts` | billed cost & UDS proxy bridge: the recording proxy, `--unshare-net` loopback bridge, and OpenRouter generation records |
| `src/engine-wrapper.ts` | the generated extension that loads the engine and reports its telemetry (never changes a request) |
| `src/taskgen.ts`, `src/repo.ts`, `src/tasks.ts` | the task set generator and the scratch repositories |
| `src/score.ts`, `src/checker.ts`, `src/compliance.ts` | fact scoring, task checking, rule compliance (both readings) |
| `src/summarize.ts`, `src/stats.ts`, `src/report.ts`, `src/gate.ts`, `src/replay.ts` | summaries, intervals, the ship gate, multi-set gate reading, the engine evidence report |
| `src/pack.ts` | raw data tarballs for single runs and multi-set gate directories (path scrub, secrets scan, SHA256SUMS) |
| `src/estimate.ts` | cost and runtime estimate |
| `mock/` | the local mock model |
| `configs/` | active arms, models, decision rules, run profiles (historical 0.7.0–0.9.0 configs in `configs/archive/`) |
| `taskset/` | the task set and its measured filler sizes |
| `results/` | the results, the reference decision rules, how to rebuild them |

## Memory and machine

The reference runs ran on a machine with 961 MB of RAM at concurrency 2 (two agent processes, each running the
scratch repository's test suite during the coding tasks). The confirmation runs ran under a guard that would stop
the run if free memory fell below 60 MB; free memory never fell below 111 MB. 2 GB or more is comfortable. On a small machine, run the test files one at a time (`node --test test/<file>.test.ts`). Under heavy
CPU load the scratch repositories' test suites slow down; mock mode allows 600 s per prompt for that reason.

A unit runs a real agent with shell access inside a scratch directory, with its own HOME and TMPDIR.
**From commit d9074d5 on, units are isolated:** each unit's agent runs inside bubblewrap ([docs/isolation.md](docs/isolation.md)).
- **What a unit sees:** a read-only root, a private `/tmp`, and `/home`, `runs/`, the scratch folder, this checkout
  and the reference runs hidden. Only its own repository, HOME, TMPDIR and session folder are writable; the agent
  build it runs is read-only. It has no capabilities and its own user, IPC, PID, and network namespaces (`--unshare-net`).
  Pi reaches its host billing proxy solely through a per-unit bind-mounted Unix domain socket bridged to private loopback
  by `src/proxy-bridge.ts`; bash commands run inside a nested `--unshare-net` tool shell that cannot reach even that
  bridge. The task checker runs the model's code in the same kind of sandbox, with no network.
- **What it needs:** `bubblewrap`, able to create user namespaces (on Ubuntu 24.04 an AppArmor profile for bwrap, root
  once, see [docs/isolation.md](docs/isolation.md)), and an ordinary user: the bench refuses to run as root. A run refuses to start when
  bwrap cannot build its sandboxes. `--unisolated` runs without them for development only; it is recorded in
  `run.json` and refused for a paid profile.
- **The October runs were not isolated** (the 0.6.0 gate ran isolated). Some of their agents searched the filesystem and found the other arm's
  repository, leftover repositories of earlier runs, and unrelated files in `/tmp` ([LIMITATIONS.md](LIMITATIONS.md), "Isolation").
- `node src/cli.ts scan <run> --out <name>` lists every probe that tried to reach outside its unit.
- A run refuses to start while the scratch folder holds an earlier run's files: clear it, or pass `--scratch <dir>`.

## Tests

```sh
npm test            # unit tests (no network, no agent)
npm run typecheck
scripts/secrets-scan.sh [extra dirs]   # gitleaks when installed, plus grep checks
```

CI (`.github/workflows/ci.yml`) runs the tests, the typecheck, `gitleaks` + grep secrets checks (`REQUIRE_GITLEAKS=1`), and one mock-mode unit against upstream Pi v1.6.0. It never calls a paid API.

## Licenses

MIT, see [LICENSE](LICENSE). The harness contains no code from Pi; it drives a Pi checkout you build yourself
(Pi is MIT-licensed). Development dependencies (TypeScript, Apache-2.0; `@types/node`, MIT) are not
redistributed. The task set, its scratch repositories and their "vendored" helper libraries are generated by
`src/taskgen.ts`. No tokenizer or model file is included.
