# PENpi-bench

A benchmark for coding agents under context pressure. It runs long, scripted coding sessions that force context cuts or compaction across matched step schedules, then tests whether the agent can still recover evicted facts and follow standing engineering rules. Each study compares agent builds side-by-side in one run on the same model and provider with full billing reconciliation: **`Pi v1.10.0`** (arm ID `stock`, upstream Pi with built-in LLM compaction; and `stock-1m` at the model's native 1M window) against **`PENpi v0.11.1`** (arm ID `candidate`, PENpi's shipping FIFO context engine via `.pi/extensions/penpi/engine-only.ts`, with Penfield persistent memory disabled so the benchmark isolates the context engine).

- **What is measured, and how**: [METHODS.md](METHODS.md)
- **What the results do not show**: [LIMITATIONS.md](LIMITATIONS.md)
- **What the baseline arms mean, and every setting the harness changes**: [docs/BASELINE.md](docs/BASELINE.md)
- **Full results, 18-directory attempt ledger, and raw archive verification**: [results/README.md](results/README.md) · [`v0.2.0` release](https://github.com/penfieldlabs/PENpi-bench/releases/tag/v0.2.0) · [`v0.1.0` archive](https://github.com/penfieldlabs/PENpi-bench/releases/tag/v0.1.0)

## Headline Results — PENpi v0.11.1 vs. Pi v1.10.0 (`v0.2.0`)

Primary study: **`v020-v3-twostep-r3-clean-20261224`** (`2026-12-24`, **clean full run, no replacements**) — 20 paired, matched-length synthetic sessions (`34` pre-replant + `42` post-replant = `76` filler steps in both arms; seed `v3-twostep-r3-0200-h1`, [taskset/taskset-v3-twostep-r3-0200-heldout.json](taskset/taskset-v3-twostep-r3-0200-heldout.json), committed and frozen before execution on harness commit `ac6ff19`), executed at `--concurrency 1` (overriding profile default `2`, permitted by CLI and applied identically to both arms) on `deepseek/deepseek-v4.1-flash-1017` (Pearl Research `fp4`, thinking `minimal`, **200k declared context window** on a native-1M model, `engine-only.ts` with Penfield memory disabled; `$8.73` total billed across `10,952/10,952` generations, `$0.0000` reconciliation gap). The same seed had 3 earlier aborted/incomplete operational attempts under identical pins, including an aborted 12-pair run at `95/96` vs. `22/96` (full 18-directory ledger in [results/README.md](results/README.md)).

**Ship Gate Verdict ([configs/decision-0200-v3-twostep-r3.json](configs/decision-0200-v3-twostep-r3.json), `maxVoidFacts: 0`):** **`PASS: no sign of harm`** on **20 of 20 kept pairs** (**20–0–0** session wins; `0/320` void facts; `0` unit replacements). Because `decision-0200-v3-twostep-r3.json` sets no fixed floor and marks both noisy-baseline checks N/A, on recall the formal gate only required PENpi ≥ Pi (`28.1%`); the substantive evidence is the **`+71.3 pt`** paired delta (**`+61.5 pts`** within 2,000 chars).

| Metric (`v3-twostep-r3`, 20 kept pairs; matched `34+42` steps) | PENpi v0.11.1 (`candidate`) | Pi v1.10.0 (`stock`) | Difference (95% CI) |
|---|---|---|---|
| **Fact recall, exact (gated)** | **99.4%** (`159/160`) | 28.1% (`45/160`) | **+71.3 pts** (paired-t `[+63.2, +79.3]`, bootstrap `[+63.8, +78.8]`) |
| **Within 2,000 chars (`within_2k`, `117` facts)** | **99.1%** (`116/117`) | 37.6% (`44/117`) | **+61.5 pts** *(normalized `116/117` vs. `48/117`, `+58.1 pts`)* |
| **Past 2,000 chars (`past_2k`, `43` facts)** | **100.0%** (`43/43`) | 2.3% (`1/43`) | **+97.7 pts** *(reachable `within_2k` two-step: `37/37` vs. `1/37`, `+97.3 pts`)* |
| **Strict 19-pair sensitivity** *(excl. `s09`)* | **99.3%** (`151/152`) | 28.9% (`44/152`) | **+70.4 pts** (paired-t `[+62.1, +78.7]`) |
| **Task success / Module / Checker compliance** | **40/40 · 40/40 · 40/40** | 39/40 · 39/40 · 35/40 | +2.5 / +2.5 / +12.5 pts *(all 95% CIs cross 0)* |
| **Context events (all 40 units)** | **300 cuts**, **0** compactions | 126 compactions (+14 failed) | Zero summarization |
| **Billed cost / Unit wall time** | `$4.54` (`$0.2271`/sess) · **895.0 s** | `$4.18` (`$0.2092`/sess) · 1,090.6 s | **+8.6% cost** · **−17.9% faster total** *(probe median `4.68 s` vs. `2.91 s`)* |

## Four-Study `v0.2.0` Suite Summary

All four studies ran identical verified builds (**PENpi v0.11.1** `bdc24d3b2be5`, **Pi v1.10.0** `23b38e60d350`) on `deepseek/deepseek-v4.1-flash-1017` (`pearl-research/fp4`, minimal thinking, `engine-only.ts`). Denominators are reported separately and never pooled; full per-category breakdowns, failure forensics (`candidate/s02/q03` pagination miss, `stock/s09/q02` bash timeout, `s14` missing lookups), and the 18-directory attempt ledger live in [results/README.md](results/README.md).

| Study | Arm | Exact recall | Normalized | Billed USD | Key takeaway |
|---|---|---:|---:|---:|---|
| **`v3-twostep-r3`** (`n=20`, primary, clean full run) | **PENpi v0.11.1** (`200k`)<br>Pi v1.10.0 (`200k`) | **159/160 (99.4%)**<br>45/160 (28.1%) | 159/160<br>49/160 | `$4.54`<br>`$4.18` | **+71.3 pts** (`+61.5 pts` within 2k; `0/320` void; `20–0–0` sessions). |
| **`v3-hard`** (`n=20`, **recovered secondary**) | **PENpi v0.11.1** (`200k`)<br>Pi v1.10.0 (`200k`) | **157/160 (98.1%)**<br>68/160 (42.5%) | 157/160<br>73/160 | `$4.14`<br>`$3.96` | **+55.6 pts** all scheduled (`+56.2 pts` common non-void); 15 pre-probe failed units recovered after credit-limit `REPEAT RUN` (`95/96` vs. `45/96`). |
| **`stock1m`** (`n=15`, 3-arm native-window) | **Pi v1.10.0 (native 1M)**<br>PENpi v0.11.1 (`200k`)<br>Pi v1.10.0 (`200k`) | **105/105 (100.0%)**<br>102/105 (97.1%)<br>71/105 (67.6%) | **105/105**<br>**105/105**<br>75/105 | `$2.39`<br>`$1.53`<br>`$1.35` | **Pi native 1M** ran 0 compactions and led exact recall (`105/105`, tied normalized) while costing **~57.0% more** (`2.83×` prompt tokens; PENpi cost **~36.3% lower**, `64.7%` fewer prompt tokens). |
| **`pin-pressure`** (`n=10`, diagnostic) | **PENpi v0.11.1** (`200k`)<br>Pi v1.10.0 (`200k`) | **100/100 (100.0%)**<br>81/100 (81.0%) | 100/100<br>84/100 | `$1.12`<br>`$0.92` | **+19.0 pts** overall: **60/60 vs. 60/60 tie** on long user-stated facts; **40/40 vs. 21/40 (`+47.5 pts`)** on file/tool facts. |

<details>
<summary><strong>Historical v0.1.0 (PENpi 0.10.0 vs. Pi v1.6.0, Dec 2026) and earlier gates (0.6.0, 0.5.0)</strong></summary>

- **PENpi `0.10.0` vs. Pi `v1.6.0` held-out matched-length study (`penpi-0100-heldout-matched-20261202`, 2026-12-02):** `PASS: no sign of harm` on 28/30 kept pairs (`35.0` vs. `35.0` filler steps): exact `280/280` (`100.0%`) vs. `212/280` (`75.7%`, `+24.3 pts`, paired-t `[+20.4, +28.2]`), normalized `+19.6 pts`, without `f09` `+22.6 pts`, without `f05` & `f09` `+25.0 pts`, tasks & compliance `56/56` both, billed `$0.1117` vs. `$0.1003` (`+11.3%`), wall time `446.6 s` vs. `515.4 s` (`−13.3%`).
- **PENpi `0.10.0` vs. Pi `v1.6.0` `taskset-v2` study (`penpi-0100-vs-stock-20261201`, 2026-12-01):** `PASS: no sign of harm` on 29/30 kept pairs: exact `289/290` vs. `223/290` (`+22.8 pts`), `+15.4%` cost per filler step.
- **0.6.0 (`2026-11-05`) and 0.5.0 (`2026-10-26`) release gates:** archived in full in [results/README.md](results/README.md).

</details>

**Three core caveats** (full operational & methodological disclosures in [LIMITATIONS.md](LIMITATIONS.md) and [results/README.md](results/README.md)):
1. **Synthetic recall, not broad SWE superiority:** Tasksets measure scripted high-entropy recall plus 2 small coding tasks per session on one model/quantized provider (`DeepSeek V4.1 Flash`, Pearl Research `fp4`, `engine-only.ts` without Penfield persistent memory).
2. **Imposed 200k context window:** Head-to-head runs cap a native-1M model at 200k tokens to force repeated compaction/eviction; Pi's summarizer also truncates tool results at 2,000 chars (affecting `43/160` `r3` facts; within 2,000 chars the `r3` delta is `+61.5 pts`).
3. **Native-1M Pi matches or beats PENpi on recall at higher cost:** Without the 200k cap (`stock1m`), `Pi v1.10.0 (native 1M)` hits `105/105` exact (`102/105` PENpi; `105/105` normalized tie) at **~57.0% higher cost** and **2.83× prompt tokens** (sensitive to cache-read pricing, 91.3–97.5% cache-read share).

Everything is scored automatically from files and replies; no model judges another model.

## Quick start: mock mode (free)

Mock mode runs the whole harness against a local mock model. No key, nothing billed. It needs Node.js 22.19 or later, git, and a built checkout of Pi:

```sh
scripts/build-pi.sh ../pi 1.10.0  # Pi v1.10.0 at 23b38e60d (the v0.2.0 baseline), built offline

npm ci
scripts/mock.sh --pi ../pi --arms stock                     # baseline arm only
scripts/mock.sh --pi ../pi --engine path/to/context-engine.ts   # both arms
```

The summary is in `runs/mock-<time>/summary.md`. Mock numbers exercise plumbing and billing-proxy paths only; they say nothing about real models.

## A real run

```sh
P=configs/profiles/penpi-0200-v3-twostep-r3.json
node src/cli.ts build --profile $P --out ../builds --source candidate=../PENpi   # both builds from fresh clones of their pins, in bwrap
B="--agent stock=../builds/stock-23b38e60d350 --agent candidate=../builds/candidate-bdc24d3b2be5"
node src/cli.ts check --profile $P $B                        # checks every pin and the sandbox; starts nothing
node src/cli.ts estimate --profile $P                        # expected cost and time
npm run bench -- $B --key-file ~/.openrouter-key
```

The key is never placed in the harness's environment: `--key-file` names a `0600` regular file (no symlinks or hard links) holding the key, or `--key-stdin` reads it; a run refuses to start if the key exists in the harness environment. Each unit's billing proxy holds the key in memory (bridged into the `--unshare-net` bubblewrap sandbox over a mode `0600` Unix domain socket) while the agent sees only a per-unit placeholder. Run as an ordinary user: the bench refuses to run as root ([docs/isolation.md](docs/isolation.md)).

`npm run bench` (and default `cli.ts check` / `estimate`) targets **`configs/profiles/penpi-0200-v3-twostep-r3.json`**, the `v0.2.0` primary study profile (`PENpi v0.11.1` vs. `Pi v1.10.0`, 20 interleaved pairs, matched `34+42` pre/post replant filler steps, active plant/replant exposure enforcement, `maxVoidFacts: 0`). The other three `v0.2.0` profiles sit beside it in `configs/profiles/` (`penpi-0200-v3-hard.json`, `penpi-0200-stock1m.json`, `penpi-0200-pin-pressure.json`), while historical `v0.1.0` (`penpi-0100-*`) and earlier profiles remain intact for reproducibility.

A paid run refuses to start unless:
- this repository is a clean checkout and the profile, arms, models, decision rules, and taskset are committed and frozen before execution (`run.json` records the commit and every SHA-256);
- each agent checkout is a bench build (`cli.ts build`) at its pinned commit with an unchanged built tree;
- the taskset lies inside this checkout (hidden from every unit) and matches `taskset.sha256`;
- the decision file matches `decisionSha256`;
- bubblewrap (`bwrap`) can build isolated sandboxes and the bench is not running as root;
- the API key is passed via `--key-file` or `--key-stdin`, never the environment.

After a run:
- `node src/cli.ts summarize <run> --out <name>` writes `<name>.md`, `<name>.json`, and `<name>.probes.jsonl` beside the frozen root files without overwriting them;
- `node src/cli.ts finalize-run <run> [--archive-dir <dir>]...` rotates pre-resume snapshots into `history/pre-resume-<stamp>/`, regenerates canonical root `summary.{md,json}` + `probes.jsonl`, and writes `attempt-ledger.json`;
- `node src/cli.ts report <run>` writes engine-specific telemetry (`report.md`);
- `node src/cli.ts rebuild <run>` recomputes summaries and reports from raw data.

## What is pinned (`v0.2.0` primary study)

| input | where | checked |
|---|---|---|
| agent builds (`stock`, `candidate`) | `agents.stock.commit` (`23b38e60d350`, `Pi v1.10.0`), `agents.candidate.commit` (`bdc24d3b2be5`, `PENpi v0.11.1`) | before and after the run: full build tree SHA-256 (`c57f63aba1a9…` and `3fcd7f7aacc1…`), zero modified tracked files |
| model and provider | `configs/models.openrouter-deepseek-pearl-research-fp4.json`: `deepseek/deepseek-v4.1-flash-1017`, `pearl-research/fp4`, `allow_fallbacks: false` | verified live at startup and on every returned OpenRouter generation record (`0` off-pin allowed; unreturned generations counted explicitly) |
| taskset | `taskset/taskset-v3-twostep-r3-0200-heldout.json` (`sha256: 44c072df70c2…`, seed `v3-twostep-r3-0200-h1`, 20 sessions) | before the run; non-truncation (`< 1,500` lines, `< 40 KB`) and 0 filler collisions verified by `verifyTwostepTaskSet` |
| decision rules | `configs/decision-0200-v3-twostep-r3.json` (`sha256: 619a3043b706…`, version 4, `maxVoidFacts: 0`) | committed and frozen before execution; harness code revision recorded in `run.json` |
| unit order | `orderSeed: "penpi-0.2.0-v3-twostep-r3-heldout"` | recorded in `run.json`; balanced arm order verified |

## Layout

| path | what |
|---|---|
| `src/cli.ts` | command line: `run`, `check`, `estimate`, `summarize`, `finalize-run`, `report`, `rebuild`, `gate`, `pack`, `build`, `scan`, `relib` |
| `src/run.ts`, `src/order.ts`, `src/prereg.ts` | run orchestration: pins, interleaved order, worker pool, shared `SpendBudget`, resume canonicalization |
| `src/unit.ts`, `src/rpc.ts`, `src/collector.ts` | single-unit execution: isolated agent over RPC in a fresh scratch repo, active plant/replant exposure checks, phase-boundary temp wipes |
| `src/proxy.ts`, `src/proxy-bridge.ts`, `src/billing.ts` | recording proxy, `--unshare-net` UDS bridge, OpenRouter generation lookup, and `/key` spend reconciliation |
| `src/taskgen.ts`, `src/taskgen-hard.ts`, `src/taskgen-twostep.ts`, `src/taskgen-pin.ts` | deterministic taskset generators (`v2`, `v3-hard`, `v3-twostep-r2`, `v3-twostep-r3`, `pin-pressure`) |
| `src/score.ts`, `src/checker.ts`, `src/compliance.ts`, `src/hard-facts.ts`, `src/timeouts.ts` | strict `ANSWER:` scoring, task checking, module/checker compliance, hard-fact & exposure auditing, timeout-by-cause classification |
| `src/summarize.ts`, `src/stats.ts`, `src/report.ts`, `src/gate.ts` | summaries, paired-session t & bootstrap CIs, ship gate, `finalize-run` / `attempt-ledger.json`, multi-set gate reader, engine telemetry report |
| `src/pack.ts` | scrubbed raw-data tarballs for runs, multi-set gates, and `--supplement` recovery archives (path map, redactions, secrets/privacy scan, `SCRUB.json`, `SHA256SUMS`) |
| `configs/`, `taskset/`, `results/`, `mock/` | pinned models/arms/decisions/profiles, frozen tasksets, published results & attempt ledger, free local mock model |

## Isolation & Machine Requirements

Each unit runs inside `bubblewrap` (`bwrap`) with `--unshare-net`, a read-only root, private `/tmp`, `/var/tmp`, `/dev/shm`, and `$TMPDIR` (wiped at phase boundaries `post-plant`, `post-replant`, and `pre-probes`), and `/home`, `runs/`, scratch root, bench checkout, and reference runs hidden ([docs/isolation.md](docs/isolation.md)). Pi reaches its host billing proxy solely through a mode `0600` Unix domain socket bridged to private loopback by `src/proxy-bridge.ts`; bash commands run in a nested `--unshare-net` tool shell (`tool-shell.sh`) that cannot reach even that bridge, and Pi's in-process file tools are guarded by `tool-guard.generated.ts` (including blocking `state/` on staged `v3-twostep` sessions). 2 GB RAM is comfortable at concurrency 1–2.

## Tests

```sh
npm test            # unit & integration tests (offline, $0)
npm run typecheck
REQUIRE_GITLEAKS=1 npm run secrets   # gitleaks + grep secrets scan
```

CI (`.github/workflows/ci.yml`) runs the test suite, TypeScript check, `gitleaks` + grep secrets scan (`REQUIRE_GITLEAKS=1`), and a mock-mode unit against upstream `Pi v1.10.0`. It never calls a paid API.

## Licenses

MIT, see [LICENSE](LICENSE). The harness contains no code from Pi; it drives a Pi checkout built from upstream release sources (MIT). Development dependencies (TypeScript, Apache-2.0; `@types/node`, MIT) are not redistributed. No tokenizer or model file is included.
