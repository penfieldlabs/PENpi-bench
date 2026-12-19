# Changelog

All notable changes to PENpi-bench are documented in this file.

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
