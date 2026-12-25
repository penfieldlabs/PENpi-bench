# Changelog

All notable changes to PENpi-bench are documented in this file.

## [0.2.0] — 2026-12-25

### Added
- **Four-study v0.2.0 benchmark suite (`PENpi v0.11.1` vs. `Pi v1.10.0`):**
  - **Primary study (`v3-twostep-r3`, `n=20`, clean full run, no replacements):** `taskset/taskset-v3-twostep-r3-0200-heldout.json` (seed `v3-twostep-r3-0200-h1`), `configs/decision-0200-v3-twostep-r3.json` (`maxVoidFacts: 0`), `configs/profiles/penpi-0200-v3-twostep-r3.json` (matched `34+42` pre/post replant filler steps, `enforcePlantExposure: true`, executed at `--concurrency 1`). Achieved `159/160` (`99.4%`) vs. `45/160` (`28.1%`) exact recall (`+71.3 pts`, 20–0–0 sessions, `0/320` void facts; `19`-pair sensitivity `151/152` vs. `44/152` = `+70.4 pts`; within 2,000 chars: `116/117` `99.1%` vs. `44/117` `37.6%` = `+61.5 pts`; past 2,000 chars: `43/43` `100.0%` vs. `1/43` `2.3%` = `+97.7 pts`; reachable `within_2k` two-step pointers: `37/37` `100.0%` vs. `1/37` `2.7%` = `+97.3 pts`).
  - **Secondary study (`v3-hard`, `n=20`, recovered supplementary evidence):** `taskset/taskset-v3-hard-0200-heldout.json`, `configs/profiles/penpi-0200-v3-hard.json` (matched `34+40` steps). Reported with full recovery provenance (`attempt-ledger.json` + scrubbed recovery supplement): `157/160` vs. `68/160` (`+55.6 pts`) all scheduled, `152/153` vs. `66/153` (`+56.2 pts`) common non-void, beside the original 12-pair `REPEAT RUN` (`95/96` vs. `45/96`).
  - **Native-window comparison (`stock1m`, `n=15`, 3 arms):** `taskset/taskset-v2-0200-stock1m.json`, `configs/profiles/penpi-0200-stock1m.json`, `configs/arms-0200.json` (`stock-1m` with `allowNoEviction: true`). `Pi v1.10.0 (native 1M)` `105/105` exact vs. `PENpi v0.11.1` (`200k`) `102/105` exact / `105/105` normalized vs. `Pi v1.10.0` (`200k`) `71/105` exact / `75/105` normalized, with `PENpi v0.11.1` at ~36.3% lower billed cost and 64.7% fewer prompt tokens than `Pi v1.10.0 (native 1M)` under 91.3–97.5% cache-read reuse.
  - **Pin-pressure diagnostic (`pin-pressure`, `n=10`):** `taskset/taskset-pin-pressure-0200.json`, `configs/profiles/penpi-0200-pin-pressure.json` (`100/100` vs. `81/100`, `+19.0 pts`; explicit source split: `60/60` vs. `60/60` tie on long user-stated facts, `40/40` vs. `21/40` `+47.5 pts` on file/tool facts).
- **Active plant/replant exposure enforcement (`src/taskgen-twostep.ts`, `src/hard-facts.ts`, `src/unit.ts`, `src/config.ts`, `src/gate.ts`, `src/summarize.ts`):**
  - Strict full-read (`read` tool, no `offset`/`limit`/pipes/filters) and verbatim-run prompts in `v3-twostep-r3`, non-truncation assertions (`< 1,500` lines and `< 40 KB`), zero filler-collision verification, and section-index spillover fix (`minIdx = 2`).
  - Symmetric per-step exposure verification (`checkStepExposure`) with at most 1 verbatim follow-up turn on non-staged steps, end-of-phase fail-fast (`checkPhaseExposure`) before filler/probes, `stateDir` blocking in `toolGuardSource`, and `maxVoidFacts: 0` enforcement in both single-run ship gate and multi-set `readGate`.
  - Explicit `### Hard-fact exposure and common-exposure accuracy` tables (`hardExposure` in `summary.json`) and `Fact recall by source` breakdowns in `summary.md`.
- **Canonical resume & export pipeline (`src/summarize.ts`, `src/run.ts`, `src/cli.ts`, `src/pack.ts`):**
  - `summarizeRun(..., { out })` always emits matching `<out>.probes.jsonl` alongside `.md` and `.json`.
  - Completed `--resume` runs and `cli.ts finalize-run <runDir> [--archive-dir <dir>]...` rotate pre-resume root snapshots into `history/pre-resume-<stamp>/`, regenerate canonical root `summary.{md,json}` + `probes.jsonl`, and write `attempt-ledger.json`.
  - `src/pack.ts` now includes canonical `probes.jsonl` and `attempt-ledger.json` in standard run tarballs and adds repeatable `--supplement <dir>[=<dest>]` and `filePattern` redactions for scrubbing and checksum-verifying recovery archives (`history/` + sibling invalid-attempt directories).
- **Harness & isolation improvements (`src/armfail.ts`, `src/isolation.ts`, `src/run.ts`, `src/unit.ts`, `src/estimate.ts`, `src/summarize.ts`):**
  - Matched pre/post replant filler schedules (`fixedPreReplantSteps`, `fixedPostReplantSteps`, `minFillerEvents`), host-backed `/tmp`, `/var/tmp`, `/dev/shm`, `$TMPDIR` phase-boundary wipes, shared `SpendBudget` reservation/cap accounting across workers and resumes, OpenRouter `/key` delta & billing-completeness reconciliation, interactive vs. billing-lookup wall-time separation, dynamic position-based (`offset >= 2,000`) `within_2k` vs. `past_2k` fact stratification, and an offline docs-provenance CI guard (`test/docs-provenance.test.ts`).

### Fixed
- **Timeout-cause diagnostic (`src/timeouts.ts`):** Fixed `probeCause()` so an early-closed HTTP 200 generation carrying a stale `clientAborted` flag followed by a long-running agent-started tool is accurately diagnosed as an agent-started tool timeout (not `"timed out still generating"`), preserving the frozen timeout-by-cause disposition (`keep pair, score probe as miss`).
- **GPG-signing-safe git fixtures (`src/repo.ts`, `test/*.test.ts`):** Pass `-c commit.gpgsign=false` in all fixture commits so `npm test` passes cleanly on machines with global GPG commit signing enabled.
- **Default profile & CI (`package.json`, `src/cli.ts`, `scripts/build-pi.sh`):** Updated default `npm run bench` profile to `configs/profiles/penpi-0200-v3-twostep-r3.json` and baseline Pi build to `v1.10.0`.

## [0.1.1] — 2026-12-19

### Fixed

#### Benchmark Integrity, Gate Standing, & Rule A
- **Default taskset generator version (`src/taskgen.ts`):** Switched `TASKSET_VERSION` from `1` to `2` so newly generated task sets never embed `f05`'s value in task prompt `t2` (legacy `--version 1` emits an explicit warning). Documented the `f05` disclosure and added verified `without f05` and `without f05 & f09` sensitivity rows for the historical `0.10.0` held-out study in `results/README.md` and `LIMITATIONS.md` without modifying pinned historical artifacts.
- **Gate standing & fail-closed checks (`src/summarize.ts`, `src/gate.ts`, `src/cli.ts`, `src/run.ts`):**
  - `gateStanding()` now requires `finishedAt`, checks `agentTreeSha256AtEnd` unconditionally (not gated on `finishedAt`), verifies `engineSha256AtEnd`, and rejects session subset runs unless explicitly allowed (`rerun`/`retry`).
  - `run.ts` records `profileSessions` and `subset` in `run.json`.
  - `gate.ts` enforces `gateStanding()` on every gate run, verifies `tasksetSha256` on disk, resolves `runInfo.runName ?? runInfo.name`, validates decision files via `loadDecision()`, honors `decision.shipGate` bounds (`maxRetrievedTokensFraction`, `maxRetrievalCutsPerProbe`, `summarization.auxiliary`, `summarization.contentCheck`), computes thrash on kept pairs only, and fails closed (`REPEAT RUN`) when candidate `notRead` triggers exceed `MAX_RERUNS` or drift trips.
  - `cli.ts rebuild` preserves early-stop and missing-end state, reads `start.json` metadata, defaults to `GATE_SETS` to catch missing sets, and passes `decisionSha256` to `readGate()`.
- **Rule A coverage & refusal matching (`src/armfail.ts`):** Added `FailingCalls` (`model calls failing:`), `unitMaxMs` (`unit over its time limit:`), and replant failures to `CONSEQUENCE_REASONS`, and fixed `isRefusal()` to recognize prefixed or quoted HTTP 429/5xx errors (e.g., `Summarization failed: 429`, `HTTP 503`, `"code": "429"`).

#### Sandbox, Isolation, & Audit Hardening
- **Host-side symlink & FIFO protection (`src/util.ts`, `src/unit.ts`, `src/repo.ts`, `src/checker.ts`):** Added `safeReadFileSync`, `safeWriteFileSync`, and `safeRemoveFileSync` (`O_NOFOLLOW | O_NONBLOCK`, regular-file + size-cap checks, symlink-safe parent checks) and applied them across `snapshotFiles()`, `removePlantFiles()`, `checkTask()`, `withStage`, replant writes, and temp-log cleanup.
- **Canonical run & scratch paths (`src/run.ts`, `src/unit.ts`):** Canonicalized `runDir`, `scratchRoot`, `unitDir`, `scratch`, and `proxyBridge` before building outer `bwrap` mounts, `unitHide`, `toolShell`, `toolGuard`, and `auditIsolation`.
- **Tool guard & session-file discovery (`src/isolation.ts`, `src/unit.ts`, `src/rulesv4.ts`, `src/requests.ts`, `src/relib.ts`):** Blocked `/proc` in `toolGuardSource`, resolved dangling/chained symlinks via `lstatSync` + `readlinkSync` with fail-closed error handling, added `/run/user` to `nodeRuntime()` broad-prefix guards, and updated `sessionFileOf()` to prefer `result.json`'s `state.sessionFile` and regular non-symlink `.jsonl` files.
- **Custom host `TMPDIR` UDS proxy hiding (`src/unit.ts`):** Added the host proxy UDS directory to both outer `bwrap` `hide` and `hiddenFromTools.dirs` so it stays masked even when host `TMPDIR` lies outside `HIDDEN`.
- **Isolation audit fixes (`src/isolation-audit.ts`):** Ignored `//` comments, regex literals (e.g. `awk '/latency/'`), and non-path tool arguments in `namedPaths`/`readsOutside`; filtered boilerplate shell/OS error lines in `historyLine`; restricted `GUARD_REASON` refusal shortcuts to single-line non-bash tool results so bash output cannot bypass leak checks.

#### Proxy, Billing, JSONL, & Scoring Resilience
- **Proxy & bridge hardening (`src/proxy.ts`, `src/proxy-bridge.ts`, `src/summarize.ts`):** Forced `accept-encoding: identity` upstream so response bytes are never compressed when scanning for generation IDs, attached `req.on("error")` and handled mid-upload aborts/refusals without leaving `scanned: undefined`, destroyed already-started responses on upstream error, drained peer sockets with `.end()` on normal close in `proxy-bridge.ts`, detached signal handlers before re-raising signals, and accounted for unattributed 200 responses in `providerPinFlag`.
- **Defensive JSONL parsing (`src/util.ts`, `src/requests.ts`, `src/rulesv4.ts`, `src/scan.ts`, `src/relib.ts`, `src/hard-facts.ts`, `src/isolation-audit.ts`):** Added `parseJsonlSafe()` so truncated trailing JSONL lines no longer crash whole-run analysis or blind `auditIsolation`.
- **Scoring, compliance, pack, & consistency (`src/score.ts`, `src/rulesv4.ts`, `src/hard-facts.ts`, `src/gate.ts`, `src/modelerrors.ts`, `src/compliance.ts`, `src/pack.ts`, `src/requests.ts`, `src/scan.ts`, `src/summarize.ts`, `src/report.ts`, `src/relib.ts`, `src/held-out.ts`, `src/timeouts.ts`, `scripts/secrets-scan.sh`):**
  - Fixed `**ANSWER: value**` markdown-bold extraction in both `extractAnswer` and `extractAnswerStrict`.
  - Stopped downgrading no-`ANSWER:` hedged or negated replies to non-substantive `"format"` misses.
  - Invalidated units with timed-out plant/replant steps in `modelCallProblems()`.
  - Aligned `compliance.ts` `ruleOk()` with `compliant()` on `task.noModule`.
  - Applied `prepareArms()` consistently across `probes.jsonl`, cross-run `--baseline-run`, `report.ts` contingency, `relib.ts`, and `held-out.ts`.
  - Fixed `pack.ts` `latin1`/`utf8` decoding in `keepSummaryCheck` and `stillParses`, tightened `unmatchedRows` matching window and `storedRows` billing lookup, closed `scan.ts` path/regex/origin blind spots, and hardened `scripts/secrets-scan.sh` for extra target directories and binary files.

## [0.1.0] — 2026-12-03

- Initial public release of PENpi-bench with the pre-registered `PENpi 0.10.0` vs stock `Pi v1.6.0` held-out matched-length and `taskset-v2` benchmark studies.
