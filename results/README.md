# Results

## `v0.2.0` Release Suite — PENpi v0.11.1 vs. Pi v1.10.0 (December 2026)

All four `v0.2.0` studies ran identical verified agent builds committed and frozen before execution on `deepseek/deepseek-v4.1-flash-1017` (`pearl-research/fp4`, thinking `minimal`, `cacheWarming: "off"`, shared retry policy `8 / 2,000 / 30,000`, full `bwrap --unshare-net` + mode `0600` UDS proxy isolation, host-backed phase-boundary temp wipes):
- **Candidate:** **`PENpi v0.11.1`** (`bdc24d3b2be5b9ce5848386b0cca1bdaa9a2b7cb`, full build tree `3fcd7f7aacc1d7f0b45071a63ee6b4d8e2981a97f64bc144c5f006e936b54caf` verified unchanged start-to-end across all four studies; built-in `.pi/extensions/penpi/engine-only.ts`, Penfield persistent memory disabled, declared 200k window).
- **Baseline:** **`Pi v1.10.0`** (`23b38e60d3506a7fefc2b31db65e680f4d7a8350`, full build tree `c57f63aba1a9a670c1a404ecfcf73efbe6549f80403c68ed4975977f2b0367e7` verified unchanged start-to-end across all four studies; arm `stock` at imposed 200k window, plus arm `stock-1m` at native 1M window in `stock1m`).
- **Harness commits:** `125c6125c6d095cb81125746fc96b6e72001042c` (`v3-hard`, `stock1m`, `pin-pressure`) and `ac6ff19943ae427e1e759b6f0cd68f26e77cf549` (`v3-twostep-r3` execution and `v3-hard` canonicalization/finalization).
- **Provenance & spend-cap notes:** All four profiles, decisions, and tasksets were **committed and frozen before execution** in local git (not timestamped in a public third-party registry before running). Clean `v3-twostep-r3`, `stock1m`, and `pin-pressure` record `maxSpendUsd: null` (no harness-enforced spending cap recorded). Because the four studies have different fact distributions and roles, their denominators are never pooled into a single combined score.

### 1. Primary Study — `v3-twostep-r3` (`v020-v3-twostep-r3-clean-20261224`, `n=20`, clean full run, no replacements)

- **Design & execution:** 20 paired synthetic sessions (`taskset/taskset-v3-twostep-r3-0200-heldout.json`, seed `v3-twostep-r3-0200-h1`, `sha256: 44c072df70c2…`; [decision-0200-v3-twostep-r3.json](../configs/decision-0200-v3-twostep-r3.json), `sha256: 619a3043b706…`, `maxVoidFacts: 0`; [penpi-0200-v3-twostep-r3.json](../configs/profiles/penpi-0200-v3-twostep-r3.json), matched `34` pre-replant + `42` post-replant = `76` filler steps, `enforcePlantExposure: true`, run at `--concurrency 1` overriding profile default `2` identically for both arms, balanced `10/10` arm-first order, `11 h 02 m 26 s` continuous elapsed). Note that this seed had 3 earlier aborted/incomplete operational attempts (documented in section 6 below, including an aborted 12-pair run at `95/96` vs. `22/96`) under identical agent and taskset pins.
- **Ship Gate Verdict:** **`PASS: no sign of harm`** on **20 of 20 kept pairs** (**20–0–0** session wins/ties/losses; smallest session margin `+3/8` facts). *(Formal-gate note: [decision-0200-v3-twostep-r3.json](../configs/decision-0200-v3-twostep-r3.json) sets no fixed floor and marks both noisy-baseline checks N/A, so on recall the formal gate only required PENpi ≥ Pi (`28.1%`); the substantive evidence is the `+71.3 pt` paired delta and `+61.5 pts` within 2,000 chars.)*
- **Execution integrity:** **40/40** decision-valid units (`39/40` raw-valid + `stock/s09` kept under decision v2/v4 timeout-by-cause rule), **`0/320` void facts**, **`0` exposure retry prompts**, **`0` unit replacements**, **`16` upstream HTTP 429 retries** (`8` per arm) recovered via the shared retry policy, **`0` isolation leaks** (`1` failed hidden-path attempt: `Pi v1.10.0` `s06/q02`).

| Metric (`v3-twostep-r3`, PENpi − Pi in percentage points) | PENpi v0.11.1 (`candidate`) | Pi v1.10.0 (`stock`) | Δ | Paired-t 95% CI | Bootstrap 95% CI |
|---|---:|---:|---:|---:|---:|
| **Overall exact (20 pairs, primary)** | **159/160 (99.4%)** | **45/160 (28.1%)** | **+71.3** | **[+63.2, +79.3]** | **[+63.8, +78.8]** |
| **Strict sensitivity (19 pairs, excl. `s09`)** | **151/152 (99.3%)** | **44/152 (28.9%)** | **+70.4** | **[+62.1, +78.7]** | **[+63.2, +78.3]** |
| Overall normalized (20 pairs) | 159/160 (99.4%) | 49/160 (30.6%) | +68.8 | [+61.0, +76.5] | [+61.9, +75.6] |
| **Within 2,000 chars (`within_2k`, `117` facts, exact)** | **116/117 (99.1%)** | **44/117 (37.6%)** | **+61.5** | — | — |
| Within 2,000 chars (`within_2k`, `117` facts, normalized) | 116/117 (99.1%) | 48/117 (41.0%) | +58.1 | — | — |
| **Past 2,000 chars (`past_2k`, `43` facts, exact)** | **43/43 (100.0%)** | **1/43 (2.3%)** | **+97.7** | — | — |
| Two-step pointers (`c1`–`c4`, all `80` facts, exact) | **80/80 (100.0%)** | 2/80 (2.5%) | +97.5 | [+93.9, +101.1] | [+93.8, +100.0] |
| Reachable `within_2k` two-step pointers (`37` facts, exact) | **37/37 (100.0%)** | 1/37 (2.7%) | +97.3 | — | — |
| Nth-of-six staged (`n1`–`n2`, exact) | **39/40 (97.5%)** | 27/40 (67.5%) | +30.0 | [+6.7, +53.3] | [+10.0, +50.0] |
| Nth-of-six staged (`n1`–`n2`, normalized) | 39/40 (97.5%) | 29/40 (72.5%) | +25.0 | [+2.9, +47.1] | [+5.0, +45.0] |
| Controls (`k1`–`k2`, exact) | **40/40 (100.0%)** | 16/40 (40.0%) | +60.0 | [+43.7, +76.3] | [+45.0, +75.0] |
| Task success & module compliance (20 pairs) | **40/40 (100.0%)** | 39/40 (97.5%) | +2.5 | [−2.7, +7.7] | — |
| Checker compliance (20 pairs, reported) | **40/40 (100.0%)** | 35/40 (87.5%) | +12.5 | [−2.5, +27.5] | — |

- **Retrieval provenance, context events, cost & latency:**
  - All 159 PENpi exact successes were supported by probe-phase retrieval (`133` search+recall, `26` search-only, `0` without context tools; expected value present in recall-only `78`, both `54`, search-only `27`, absent from both `0`). Mean retrieval thrash: `1,662` tokens/fact probe (`265,877` total vs. `20,000` bound) and `0.015` retrieval-caused cuts/probe (`3/200` vs. `0.25` bound).
  - Context events: `PENpi v0.11.1` performed `300` cuts (`293` by filler end), `0` compactions, `0` summarization requests, `0` silent-truncation warnings. `Pi v1.10.0` performed `126` successful compactions (`122` by filler end) plus **`14` failed compaction attempts** across `s04`, `s15`, and `s19` (`258` extra summary generations).
  - Billing & tokens: `$4.542318` (`$0.2271`/session) vs. `$4.183380` (`$0.2092`/session) → **+8.6% cost** (`1.086×`; 19-pair: `$4.3349` vs. `$3.9656` = `+9.3%`), `$8.725698` summed over `10,952/10,952` returned generations (`0` missing, `$0.0000` gap to API-key usage delta). Billed prompt tokens `487.82M` vs. `468.90M` (`+4.0%`), uncached input `45.98M` vs. `32.08M` (**+43.3%**), cache-read `441.84M` vs. `436.83M`, visible output `0.80M` vs. `1.72M`, reasoning `2.26M` vs. `2.51M`.
  - Wall time & fact latency: `PENpi v0.11.1` was **17.9% faster in total unit wall time** (`895.0 s` vs. `1,090.6 s`; 19-pair `899.0 s` vs. `1,044.7 s` = `−14.0%`) and **19.5% faster in interactive wall time** (`822.1 s` vs. `1,020.9 s`; 19-pair `826.0 s` vs. `975.3 s` = `−15.3%`). Per-probe fact latency: **median `4.68 s` vs. `2.91 s`** (`p90` `7.91 s` vs. `6.38 s`), **mean `5.23 s` vs. `9.35 s`** (**19-pair mean `5.23 s` vs. `3.62 s`** — `Pi v1.10.0` was faster on typical individual fact probes, and the single `s09/q02` timeout reverses the 20-pair arithmetic mean).
- **Mandatory disclosures on `v3-twostep-r3`:**
  - **Single PENpi miss (`candidate/s02/q03`, `n2`):** `context_search` matched 11 entries and displayed the 10 newest on page 1; execution 1 (`32333083`) fell on page 2, and the model answered execution 2 (`44791307`). Genuine search-pagination and occurrence-selection miss (`Pi v1.10.0` answered correctly).
  - **`stock/s09/q02` bash timeout:** `Pi v1.10.0` launched a recursive `find`/`grep` bash command that ran for `898.5 s` until the `900 s` probe abort. Under the frozen v2/v4 timeout-by-cause rule, this keeps the pair and scores the probe as a miss (`timed out`). A classifier defect in `src/timeouts.ts:96` (fixed in `v0.2.0` without modifying the frozen summary) previously labeled this in prose as *"still generating"* due to a stale `clientAborted` flag on an HTTP 200 generation that ended `898.6 s` earlier (`finishReason: "tool_calls"`). The expected answer was present in Pi's final compaction summary, so this miss reflects timeout failure to deliver an answer rather than summary loss alone.

### 2. Secondary Study — `v3-hard` (`v020-v3-hard-pilot2-20261222`, `n=20`, recovered supplementary evidence)

> **Recovery & procedural disclosure:** The `v3-hard` study experienced an API credit-limit interruption. Its original 12-complete-pair reading returned **`REPEAT RUN`** (`95/96` vs. `45/96`, `+52.1 pts`) under the registered 10%-dropped exclusion policy. We subsequently recovered 15 failed units (`8` candidate, `7` Pi; `3` HTTP 402 + `42` HTTP 403 responses; `$0.190166` billed) under unchanged agent, taskset, and configuration pins (`s12` had ~5.9 h between arm starts). None of those 15 failed attempts reached the probes, and **0 valid units were replaced**. Because unit-level recovery deviates from the repeat-not-patch rule in [METHODS.md](../METHODS.md), we report the recovered 20-pair comparison as **supplementary evidence** alongside the original `REPEAT RUN` reading, `attempt-ledger.json`, scrubbed recovery supplement (`history/` + `keylimit-archive`), and common-exposure sensitivity.

- **Execution & finalization:** Ran on harness commit `125c612` (matched `34` pre-replant + `40` post-replant = `74` filler steps, [penpi-0200-v3-hard.json](../configs/profiles/penpi-0200-v3-hard.json), [decision-0200-v3-scaled.json](../configs/decision-0200-v3-scaled.json); seeded arm-order shuffle scheduled `Pi v1.10.0` first in `12/20` pairs), canonicalized via `cli.ts finalize-run` on `ac6ff19` (`40/40` final valid units, `55` total attempts, `$8.098733` final + `$0.190166` archived = `$8.288899` reconciled exactly to API-key delta, `11,176/11,176` generations returned).

| `v3-hard` basis | PENpi v0.11.1 (`candidate`) | Pi v1.10.0 (`stock`) | Δ | Paired-t 95% CI | Bootstrap 95% CI |
|---|---:|---:|---:|---:|---:|
| **All scheduled facts (20 pairs)** | **157/160 (98.1%)** | **68/160 (42.5%)** | **+55.6 pts** | **[+41.9, +69.4]** | **[+43.1, +68.1]** |
| **Common non-void facts** *(11 void arm-facts: 7 PENpi, 4 Pi)* | **152/153 (99.3%)** | **66/153 (43.1%)** | **+56.2 pts** | — | — |
| Original uninterrupted 12 complete pairs (`REPEAT RUN`) | 95/96 (99.0%) | 45/96 (46.9%) | +52.1 pts | — | — |
| Normalized recall (20 pairs) | 157/160 (98.1%) | 73/160 (45.6%) | +52.5 pts | — | — |
| Task success / Module / Checker (20 pairs) | 40/40 · 40/40 · 40/40 | 40/40 · 36/40 · 36/40 | — | — | — |
| Final billed cost (20 pairs) | `$4.1367` | `$3.9620` | +4.4% | — | — |

### 3. Secondary Study — Native-Window Comparison `stock1m` (`v020-stock1m-clean-20261223`, `n=15`, 3 arms, clean full run)

- **Design:** 15 sessions (`taskset/taskset-v2-0200-stock1m.json`, `sha256: fa0626c7ce43…`, taskset version 2 — no `f05` tip leak, matched `35` filler steps, harness commit `125c612`, [penpi-0200-stock1m.json](../configs/profiles/penpi-0200-stock1m.json), [decision-0200-stock1m.json](../configs/decision-0200-stock1m.json), `sha256: 07d2f4764912…`) comparing **`Pi v1.10.0 (native 1M)`** (`stock-1m`, `allowNoEviction: true`, `0` compactions) against **`PENpi v0.11.1` (`200k`)** and **`Pi v1.10.0` (`200k`)**.

| Arm (`stock1m`, `n=15` sessions, `105` facts, `30` tasks) | Exact recall | Normalized | Task / Module / Checker | Billed USD | Notes |
|---|---:|---:|---:|---:|---|
| **`Pi v1.10.0 (native 1M)`** (`stock-1m`) | **105/105 (100.0%)** | **105/105 (100.0%)** | 30/30 · 30/30 · 30/30 | `$2.3945` | 0 compactions; `0` missing generations; beats PENpi on exact recall. |
| **`PENpi v0.11.1` (`200k`)** (`candidate`) | 102/105 (97.1%) | **105/105 (100.0%)** | 30/30 · 30/30 · 30/30 | **`$1.5253`** | **~36.3% lower billed cost** & **64.7% fewer prompt tokens** vs. Pi native 1M (91.3–97.5% cache-read reuse); 3 exact misses were formatting-only (`833,183`, `91.49 MiB`, `94.30 MiB`). |
| **`Pi v1.10.0` (`200k`)** (`stock`) | 71/105 (67.6%) | 75/105 (71.4%) | 30/30 · 30/30 · 30/30 | `$1.3539` | Same-window 200k delta: PENpi `+29.5 pts` exact (paired-t `[+18.6, +40.5]`, bootstrap `[+20.0, +39.1]`). |

- **Billing completeness disclosure (`s14`):** `5,649` of `5,678` generations returned; **29 missing lookups**, all in `s14` (`13/133` PENpi, `16/111` Pi 200k crossing the 10% warning threshold, `0` Pi native 1M). Aggregate gap vs. API-key usage delta is `$0.017664` (`0.334%`: `$5.273664` summed vs. `$5.291328` key delta). Conservatively attributing the entire `$0.0177` gap to PENpi still yields **~35.6% lower cost** than `Pi v1.10.0 (native 1M)`.

### 4. Diagnostic Study — Pin-Pressure (`v020-pin-pressure-clean-20261223`, `n=10`, clean full run)

- **Design:** 10 sessions (`taskset/taskset-pin-pressure-0200.json`, matched `35` filler steps, harness commit `125c612`, [penpi-0200-pin-pressure.json](../configs/profiles/penpi-0200-pin-pressure.json); seeded arm-order shuffle scheduled `Pi v1.10.0` first in `7/10` pairs), `$2.044386` total (`$1.1228` PENpi vs. `$0.9215` Pi; `2,908/2,908` generations reconciled, `$0.0000` gap).
- **Results & mandatory source split:** Overall exact recall **`100/100` (100.0%) vs. `81/100` (81.0%)** (`+19.0 pts`, paired-t `[+12.7, +25.3]`, bootstrap `[+14.0, +24.0]`; normalized `100/100` vs. `84/100`). Tasks & module compliance **`20/20` vs. `20/20`** (checker `20/20` vs. `16/20`).
  - **Long user-stated facts (`u01`–`u06`):** **`60/60` vs. `60/60` (`+0.0 pts` tie)** — PENpi handled long user messages without loss, but showed no observed advantage over `Pi v1.10.0` on user-stated facts. Note also that the 4 designated mid-session user messages occurred during the planting sequence before the 35 filler steps.
  - **File & tool-output facts (`f07`–`f10`):** **`40/40` vs. `21/40` (`+47.5 pts`)** (`20/20` vs. `12/20` file facts, `20/20` vs. `9/20` tool-output facts) — 100% of the `+19.0`-point overall difference came from file/tool facts.

### 5. Suite Billing Reconciliation (`v0.2.0`)

| Study | Generations | Missing | Final-unit billed USD | API-key delta USD | Reconciliation |
|---|---:|---:|---:|---:|---|
| `v3-twostep-r3` (`n=20`) | 10,952 | 0 | `$8.725698` | `$8.725698` | Exact (`$0.000000` gap) |
| `v3-hard` (`n=20`, recovered) | 11,176 | 0 | `$8.098733` | `$8.288899` | Exact (`+$0.190166` = 15 archived invalid attempts) |
| `stock1m` (`n=15`, 3 arms) | 5,678 | 29 (`s14`) | `$5.273664` | `$5.291328` | `$0.017664` (`0.334%` gap; disclosed) |
| `pin-pressure` (`n=10`) | 2,908 | 0 | `$2.044386` | `$2.044386` | Exact (`$0.000000` gap) |
| **Total (4 studies)** | **30,714** | **29** | **`$24.142482`** | **`$24.350311`** | Full suite reconciled |

### 6. Complete 18-Directory `v020-*` Attempt-Disposition Ledger

Every `v020-*` run directory executed during the December 2026 development and evaluation cycle is accounted for below (zero outcome-based cherry-picking; several discarded operational attempts already favored `PENpi v0.11.1`):

| Directory (`v020-*`) | Outcome / Units | Disposition & Reason |
|---|---|---|
| `v020-v3-twostep-r3-clean-20261224` | 40 decision-valid units (`159/160` vs. `45/160`) | **Primary published study** (clean full run, no replacements, `0/320` void). |
| `v020-v3-hard-pilot2-20261222` | 40 final valid units, 55 attempts (`157/160` vs. `68/160`) | **Published recovered secondary study** (original 12-pair `REPEAT RUN` `95/96` vs. `45/96`; 15 pre-probe failed units recovered). |
| `v020-v3-hard-pilot2-20261222-keylimit-archive` | 15 invalid attempts (`$0.190166`, 0 reached probes) | **Published recovery supplement** supporting `v3-hard` `attempt-ledger.json`. |
| `v020-stock1m-clean-20261223` | 45/45 valid units (`105/105` vs. `102/105` vs. `71/105`) | **Published secondary native-window study** (`s14` 29 missing lookups disclosed). |
| `v020-pin-pressure-clean-20261223` | 20/20 valid units (`100/100` vs. `81/100`) | **Published diagnostic study** (`60/60` user-fact tie + `40/40` vs. `21/40` file/tool). |
| `v020-v3-twostep-r2-full-20261223` | 40/40 units (`143/160` vs. `36/160`; common non-void `81/82` vs. `29/82`) | **Superseded predecessor:** `112/320` void arm-facts (`57` PENpi, `55` Pi) due to non-verbatim `r2` prompts & `../state/*.next` snooping; motivated `v3-twostep-r3`. |
| `v020-v3-twostep-r3-20261224-badpath-abort` | 21 invalid units | **Aborted operational attempt:** incorrect runtime `PATH`, failed exposure, billing stop. |
| `v020-v3-twostep-r3-pilot-20261224` | 4 units (2 valid) | **Pre-run pilot:** rate limiting, model errors, spend-reservation stop. |
| `v020-v3-twostep-r3-full-20261224` | 25/40 valid units (`95/96` vs. `22/96` on 12 complete pairs) | **Mandatory `REPEAT RUN`:** 8 dropped pairs (14 credit-related invalid units + 1 exposure failure); note clean `r3` has a smaller advantage than this aborted attempt. |
| `v020-v3-hard-pilot-20261222` | 1 completed invalid unit, 1 partial | **Discarded pilot:** genuine `/tmp` isolation failure (fixed in `125c612` before all clean runs). |
| `v020-stock1m-pilot-20261222` | 4/45 units | **Aborted pilot:** spend-reservation stop. |
| `v020-stock1m-full-20261223` | 23/45 units | **Aborted partial run:** incomplete-billing fail-closed stop. |
| `v020-pin-pressure-full-20261223` | 15/20 units | **Aborted partial run:** incomplete-billing fail-closed stop. |
| `v020-tier2-pilot` | 32 exploratory units | **Separate exploratory memory experiment** (Tier 2 Penfield harness, outside FIFO release suite). |
| `v020-tier2-v2-pilot` | 32 exploratory units | **Separate exploratory memory experiment** (Tier 2). |
| `v020-tier2-v2-heldout` | 120 exploratory units | **Separate exploratory memory experiment** (Tier 2). |
| `v020-tier2-v3-pilot` | 32 exploratory units | **Separate exploratory memory experiment** (Tier 2). |
| `v020-tier2-v3-heldout` | 120 exploratory units | **Separate exploratory memory experiment** (Tier 2; isolation failures flagged, formal verdicts withheld). |

### 7. Published Release Archives & Provenance (`v0.2.0`)

Scrubbed raw archives and `SHA256SUMS` are published on the [`v0.2.0` GitHub Release](https://github.com/penfieldlabs/PENpi-bench/releases/tag/v0.2.0) (see `## Raw data` and `## Rebuild` below for full verification commands):

| Archive | Size | SHA-256 |
|---|---|---|
| [`penpi-0200-v3-twostep-r3-clean-20261224.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-v3-twostep-r3-clean-20261224.tar.gz) | 59,278,873 B (385 files) | `446f4621479e2b3b54b75153706eb24f9383008d22799668046a57b7366a9a51` |
| [`penpi-0200-v3-hard-pilot2-20261222.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-v3-hard-pilot2-20261222.tar.gz) | 55,919,578 B (386 files) | `65a96228d77fbba77f9881c1666b11734217d5fe83d767d8fcf0d1cc47f1ed38` |
| [`penpi-0200-v3-hard-pilot2-20261222-recovery-supplement.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-v3-hard-pilot2-20261222-recovery-supplement.tar.gz) | 1,762,823 B (150 files) | `a03067fffb1d6a62579f8a1b024d0bf8e8e44eb8473175f885222f0c7750659d` |
| [`penpi-0200-stock1m-clean-20261223.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-stock1m-clean-20261223.tar.gz) | 29,918,756 B (425 files) | `a6e128c37154457f11d99fcfea9c3dd05c909cd6687c23a660f5eb1ac254eac1` |
| [`penpi-0200-pin-pressure-clean-20261223.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-pin-pressure-clean-20261223.tar.gz) | 15,215,809 B (195 files) | `b60858ef36341420b3e062806344e589071adddd0dc96ba33faabb458151e54c` |

- **Provenance note (`benchCommit` SHAs):** The `benchCommit` SHAs recorded inside the `v0.2.0` tarballs (`125c6125c6d0` for `v3-hard`, `stock1m`, and `pin-pressure`; `ac6ff19943ae` for `v3-twostep-r3` and `v3-hard` finalization) are the exact pre-squash development commits on `feat/fifo-v020` prior to the clean single-commit `v0.2.0` release squash. Every pinned profile, decision, and taskset SHA-256 (`619a3043b706…`, `166986e8ee42…`, `07d2f4764912…`, `44c072df70c2…`, `a196729347b7…`, `fa0626c7ce43…`, `4b4d3eae6a61…`) matches `v0.2.0` verbatim and rebuilds identical per-arm scores offline.

---

## Historical `v0.1.0` Status (PENpi 0.10.0 vs. Pi v1.6.0, December 2026)

- **The primary `0.10.0` head-to-head study is the held-out matched-length run (`penpi-0100-heldout-matched-20261202`, 2026-12-02), PENpi `0.10.0` (`d4668bf9343b`) vs. Pi `v1.6.0` (`faac585884ae`), under [decision-0100-heldout.json](../configs/decision-0100-heldout.json) (version 4).** All 60 units ran to completion in `4.1 h` (`$6.8817` exact OpenRouter API key usage delta across all 60 units; `$6.4043` summed over `7,408` of `7,490` returned OpenRouter generation records, `$6.4737` Pi-computed; `82` unreturned generations = `1.1%` across 9 units — `29` candidate across 5 units, `53` stock across 4 units — disclosed below).
  - **Scope & disclosures:** tests PENpi's Tier-1/Tier-3 context engine alone (`engine-only.ts`, `--no-extensions`, Penfield persistent memory disabled) under a declared `200,000`-token window on a `1,048,576`-native model (`deepseek/deepseek-v4.1-flash-1017`, Pearl Research `fp4`), using a **fresh pre-registered 30-session held-out seed** (`penpi-0100-public-heldout`, [taskset-0100-heldout.json](../taskset/taskset-0100-heldout.json), sha256 `3fd17978…`) and **matched fixed filler length (`35.0` vs. `35.0` steps in both arms**, `minFillerEvents: 2`). This directly addresses both `e4-v1` test-set reuse and the `18.8` vs. `34.3` filler-step asymmetry of earlier event-gated runs. **Taskset `f05` disclosure:** `taskset-0100-heldout.json` was generated before `v0.1.1` flipped `TASKSET_VERSION` to `2` and therefore carries `"version": 1`, which embeds the banned library name (`f05`) verbatim in `t2`'s tip right before `q01`–`q10` in all 30 sessions (both arms received the same `t2` prompt; removing `f05` widens the exact gap from `+24.3` to `+26.6 pts` and normalized gap from `+19.6` to `+21.8 pts`, shown in the table below). Synthetic single-occurrence task structure, `200k`/`fp4` scope, `0%` Penfield memory coverage, and repeated-key real-world workloads (`v3-hard` / `v3-twostep-r2`) remain caveats ([LIMITATIONS.md](../LIMITATIONS.md)).
  - **Ship Gate Verdict: `PASS: no sign of harm`**, on **28 of 30 kept pairs** (`NOISY BASELINE` clean: `0 of 28` stock units held `< 5/10` planted values).
  - **Fact recall, exact (gated):** `candidate` **100.0% (280/280)** vs. `stock` **75.7% (212/280)** — **`+24.3 pts`** (**session-level paired t `[+20.4, +28.2]`**, **bootstrap `[+20.7, +27.9]`**; gated Newcombe `[+19.4, +29.6]`). *(Across all 30 pairs including the 2 dropped stock-isolation pairs: `candidate` `300/300` (`100.0%`) vs. `stock` `220/300` (`73.3%`).)*
  - **Fact recall, normalized (reported):** `candidate` **100.0% (280/280)** vs. `stock` **80.4% (225/280)** — **`+19.6 pts`** (**session-level paired t `[+15.9, +23.4]`**, **bootstrap `[+16.1, +23.2]`**; Newcombe `[+15.2, +24.7]`).
  - **Per-fact & without-`f09` breakdown (28 kept pairs):**

    | Fact subset (`n`) | `candidate` (exact / norm) | `stock` (exact / norm) | Gap (exact / norm) | Note |
    |---|---|---|---|---|
    | User-stated `f01`–`f06` (`168`) | `168/168` (`100.0%`) / `168` | `167/168` (`99.4%`) / `168` (`100.0%`) | `+0.6` / `+0.0 pts` | All prompts <= 490 chars (`< 2,000` pin cap); sole stock exact miss is formatting on `f05`. Note: `taskset-0100-heldout.json` is `"version": 1` (`f05` embedded in `t2` in all 30 sessions). |
    | `f10` script metric (`28`) | `28/28` (`100.0%`) / `28` | `18/28` (`64.3%`) / `24/28` (`85.7%`) | `+35.7` / `+14.3 pts` | Within `2,000` chars; `4` stock misses absent from summary, `6` formatting-only. |
    | `f09` audit number (`28`) | `28/28` (`100.0%`) / `28` | `17/28` (`60.7%`) / `23/28` (`82.1%`) | `+39.3` / `+17.9 pts` | Planted past Pi's `2,000`-char summarizer tool truncation in all 30 sessions (`6` stock answers missed exact only for formatting). |
    | `f07` + `f08` file keys (`56`) | `56/56` (`100.0%`) / `56` | `10/56` (`17.9%`) / `10/56` (`17.9%`) | `+82.1` / `+82.1 pts` | `5/28` each on `f07` and `f08` in stock; all `46` stock misses were absent from compaction summaries and answered `unknown`. |
    | **Observed file/tool `f07`–`f10` (`112`)** | **`112/112` (`100.0%`) / `112`** | **`45/112` (`40.2%`) / `57/112` (`50.9%`)** | **`+59.8` / `+49.1 pts`** | All `f07`–`f10` entries were evicted from candidate's active window before probing and recovered via `context_search`/`context_recall`. |
    | **All without `f09` (`252`)** | **`252/252` (`100.0%`) / `252`** | **`195/252` (`77.4%`) / `202/252` (`80.2%`)** | **`+22.6` / `+19.8 pts`** | Removes the `2,000`-char summarizer truncation effect on `f09`. |
    | **All without `f05` (`252`)** | **`252/252` (`100.0%`) / `252`** | **`185/252` (`73.4%`) / `197/252` (`78.2%`)** | **`+26.6` / `+21.8 pts`** | Removes `f05` (embedded in `t2` under `"version": 1` across all 30 sessions). |
    | **All without `f05` & `f09` (`224`)** | **`224/224` (`100.0%`) / `224`** | **`168/224` (`75.0%`) / `174/224` (`77.7%`)** | **`+25.0` / `+22.3 pts`** | Removes both `f05` (`t2` tip leak) and `f09` (summarizer `2,000`-char truncation). |

  - **Task success & compliance:** `candidate` **100.0% (56/56)** vs. `stock` **100.0% (56/56)** (`+0.0 pts [-6.4, +6.4]`) on task success, module compliance, and checker compliance (`0` reading disagreements in either arm).
  - **Zero summarization, zero false warnings, & matched-length events:** at matched **`35.0` vs. `35.0` filler steps**, `candidate` made **`6.3` cuts/unit** (kept 28 mean `6.25`, range `5–11`), **0** compaction events, **0** unmatched proxy requests (`3,826` requests = `3,826` assistant messages), **0** summarization prompts, **0** silent-truncation warnings, **0** candidate isolation attempts/leaks, and low thrash (**265** retrieved tokens/fact probe vs. `20,000` bound; **0.003** retrieval-caused cuts/probe vs. `0.25` bound). `stock` ran **`2.7` compactions/unit** (`81` compactions, `154` summary calls = `81` history + `73` turn-prefix across 30 units; kept 28: `8` units with 2 compactions, `20` with 3). Stock's compaction summaries held `215/280` planted values verbatim (`208/280` whole-token) after compaction 1, `215/280` (`208/280`) after compaction 2, `154/200` (`147/200`) across the 20 units reaching compaction 3, and `215/280` (`208/280`) in the final summary at probes; `61` of stock's `68` exact misses (`89.7%`) were absent from its final compaction summary. Reasoning-only length stops (D15): `candidate` `25` (`20` resolved, `5` repeated, `0` ended) vs. `stock` `24` (`1` resolved, `23` step ended without answer).
  - **Apples-to-apples matched-length cost & wall time (`35.0` vs. `35.0` steps, 28 kept pairs):**
    - Mean billed cost/unit: `candidate` **`$0.1117`** (`$0.11` rounded) vs. `stock` **`$0.1003`** (`$0.10` rounded) — **ratio `1.11×` (`+11.3%`)**. On Pi-computed cost across every request (covering the `82` unreturned generations): `candidate` **`$0.1125`** vs. `stock` **`$0.1020`** (**ratio `1.10×`, `+10.3%`**).
    - Mean filler-step cost: `candidate` **`$0.00277`/step** (`$0.0028` rounded) vs. `stock` **`$0.00253`/step** (`$0.0025` rounded) — **`+9.3%`** billed (`+8.4%` Pi-computed: `$0.00278` vs. `$0.00257`). Probe cost: `$0.0008`/fact probe (`$0.0136`/unit) vs. `$0.0005` (`$0.0107`/unit); `stock` spent `6.1%` of Pi cost on compaction summaries, while `candidate` carried a larger rolling prompt window (`11.19M` vs. `10.49M` prompt tokens/unit; `1.01M` vs. `0.77M` uncached input).
    - Mean unit wall time: `candidate` **`446.6 s`** (`9.5 s`/filler step) vs. `stock` **`515.4 s`** (`11.4 s`/filler step) — **`candidate` was `13.3%` faster in wall-clock time** at matched 35-step session length.
  - **Dropped pairs (`s05` and `s19`, 2 of 30 <= 10% limit):** Both `candidate s05` (`10/10`) and `candidate s19` (`10/10`) were valid with `0` leaks. `stock s05` (`8/10`) and `stock s19` (`0/10`) both ran bash probes against hidden paths after losing facts to compaction (blocked by `bwrap`), triggering `isolation-audit.ts` leak flags (`s05 q01`, `s19 q05`, `s19 q09`). Dropping both slightly helped `stock` (all 30 pairs: `300/300` vs. `220/300` = `+26.7 pts`).
  - **Provider pin & run pins:** bench commit `2d26af08199384698d47a9d667d6804deda95a06` (`0` uncommitted changes), profile `configs/profiles/penpi-0100-heldout-matched.json` (sha256 `19b707dc…`), decision `configs/decision-0100-heldout.json` (sha256 `bf1ad971…`), taskset `taskset/taskset-0100-heldout.json` (sha256 `3fd17978…`), models `configs/models.openrouter-deepseek-pearl-research-fp4.json` (`deepseek/deepseek-v4.1-flash-1017`, Pearl Research `fp4`; `7,408` of `7,490` generations returned — `3,797/3,826` candidate, `3,611/3,664` stock — all on Pearl Research endpoint `e9ec4131`, `0` off-pin; `82` unreturned across 9 units, with `stock/s30` flagged non-gated at `39/110` unreturned `>10%`), stock Pi `v1.6.0` (`faac585884ae`, build tree `4f08ea8bcb36` unchanged), candidate PENpi `0.10.0` (`d4668bf9343b`, build tree `cde080a6867d` unchanged), full `bwrap --unshare-net` + UDS proxy bridge isolation.
- **Earlier `0.10.0` `taskset-v2` head-to-head study (`penpi-0100-vs-stock-20261201`, 2026-12-01), under [decision-0100.json](../configs/decision-0100.json) (version 4).** All 60 units ran to completion (`$5.0111` total OpenRouter key spend delta across 60 units; `$4.9954` sum over `6,197` of `6,218` returned OpenRouter generation records, with `21` unreturned generations across 7 units — `12` candidate, `9` stock — disclosed below).
  - **Scope & disclosures:** tests PENpi's Tier-1/Tier-3 context engine alone (`engine-only.ts`, `--no-extensions`, Penfield persistent memory disabled) under a declared `200,000`-token window on a `1,048,576`-native model (`deepseek/deepseek-v4.1-flash-1017`, Pearl Research `fp4`) using the 30 `e4-v1` (`taskset-v2`) sessions (see the fresh held-out matched-length study above). Candidate ran commit `2bf8c1561ee1` (`.pi/extensions/penpi/engine/**` is identical to `0.10.0` except the post-audit `textOfContent` image-newline alignment in `estimator.ts`, which has no effect on text-only `taskset-v2` sessions).
  - **Ship Gate Verdict: `PASS: no sign of harm`**, on **29 of 30 kept pairs** (`NOISY BASELINE` clean: `0 of 29` stock units held `< 5/10` planted values).
  - **Fact recall, exact (gated):** `candidate` **99.7% (289/290)** vs. `stock` **76.9% (223/290)** — **`+22.8 pts`** (**session-level paired t `[+18.6, +26.9]`**, **bootstrap `[+19.0, +26.6]`**; gated Newcombe `[+18.0, +28.0]`).
  - **Fact recall, normalized (reported):** `candidate` **99.7% (289/290)** vs. `stock` **80.3% (233/290)** (**`+19.3 pts`**, `paired t [+15.3, +23.4]`, `Newcombe [+14.9, +24.3]`). Re-reading under the post-fix `lib` normalizer (`score.ts`, normalizing `"textual (vendor/textual.js)"` -> `"textual"` on `s20 q09 f05`) yields `candidate` **100.0% (290/290)** vs. `stock` **80.3% (233/290)** (**`+19.7 pts`**, `paired t [+15.7, +23.7]`).
  - **Per-fact & without-`f09` breakdown (29 kept pairs):**

    | Fact subset (`n`) | `candidate` (exact / norm as stored) | `stock` (exact / norm) | Gap (exact / norm) | Note |
    |---|---|---|---|---|
    | User-stated `f01`–`f06` (`174`) | `173/174` (`99.4%`) / `173` | `174/174` (`100.0%`) / `174` | `-0.6` / `-0.6 pts` | All prompts <= 490 chars (`< 2,000` pin cap); sole candidate miss is `s20 q09 f05` (`"textual (vendor/textual.js)"`). |
    | `f10` script metric (`29`) | `29/29` (`100.0%`) / `29` | `21/29` (`72.4%`) / `23/29` (`79.3%`) | `+27.6` / `+20.7 pts` | Within `2,000` chars; decoy prompt only asked whether any region was over budget. |
    | `f09` audit number (`29`) | `29/29` (`100.0%`) / `29` | `10/29` (`34.5%`) / `18/29` (`62.1%`) | `+65.5` / `+37.9 pts` | Planted at chars `4,507–4,516`, past Pi's `2,000`-char summarizer tool truncation in all 30 sessions (`8` stock answers missed exact only for commas). |
    | `f07` + `f08` file keys (`58`) | `58/58` (`100.0%`) / `58` | `18/58` (`31.0%`) / `18/58` (`31.0%`) | `+69.0` / `+69.0 pts` | Decoy prompts asked only shard/service counts; plant files are removed after planting (`unit.ts`) so neither arm can re-read them from disk. |
    | **Observed file/tool `f07`–`f10` (`116`)** | **`116/116` (`100.0%`) / `116`** | **`49/116` (`42.2%`) / `59/116` (`50.9%`)** | **`+57.8` / `+49.1 pts`** | All `f07`–`f10` entries were evicted from candidate's active window before probing and recovered via `context_search`/`context_recall`. |
    | **All without `f09` (`261`)** | **`260/261` (`99.6%`) / `260`** | **`213/261` (`81.6%`) / `215/261` (`82.4%`)** | **`+18.0` / `+17.2 pts`** | Removes the `2,000`-char summarizer truncation effect on `f09`. |

  - **Task success & compliance:** `candidate` **100.0% (58/58)** task success, **100.0% (58/58)** module compliance, **100.0% (58/58)** checker compliance vs. `stock` **100.0% (58/58)** task success, **100.0% (58/58)** module compliance, **96.6% (56/58)** checker compliance.
  - **Zero summarization & zero false silent-truncation warnings:** across all 30 candidate units, **0** compaction events, **0** unmatched proxy requests, **0** summarization prompts (vs. `stock`: 90 compactions, 176 summary calls), **0** silent-truncation warnings, **0** candidate isolation attempts/leaks, and low thrash (**264** retrieved tokens/fact probe vs. `20,000` bound; **0.000** retrieval cuts/probe). Stock's compaction summaries held `226, 226, 226` of `290` planted values verbatim (`221, 221, 221` whole-token) after compactions 1, 2, and 3 (all loss occurred at compaction 1, which had already happened by step ~18 in all 29 kept pairs).
  - **Billed cost & wall time (lead with per-filler-step cost):** `candidate` cost **`+15.4%` more per filler step** (**`$0.0030`/filler step** vs. `stock` **`$0.0026`/filler step**), and more per fact probe (`$0.0006` vs. `$0.0003`) due to retrieval tool calls. Per-unit mean billed cost (`$0.0684`/unit, `18.8` steps, `314.6 s` mean vs. `stock` `$0.0978`/unit, `34.3` steps, `495.1 s` mean, `6.9%` spent on compaction summaries) reflects the filler-length difference, not a per-step cost saving.
  - **Dropped pair (`s02`, 1 of 30 <= 10% limit):** `candidate s02` was valid (`10/10`, `0` leaks); `stock s02` (`6/10`) attempted a hidden path via bash, was blocked by `bwrap` (`Command exited with code 1`), and the pre-fix `historyLine()` check in `isolation-audit.ts` falsely flagged that exit string as matching an earlier bash error line (dropping `s02` slightly helped `stock`: all 30 pairs would be `299/300` vs `229/300` = `+23.3 pts`).
  - **Provider pin & run pins:** profile `configs/profiles/penpi-0100-vs-stock.json`, models `configs/models.openrouter-deepseek-pearl-research-fp4.json` (`deepseek/deepseek-v4.1-flash-1017`, Pearl Research `fp4`; `6,197` of `6,218` generation IDs returned by OpenRouter — `2,583/2,595` candidate, `3,614/3,623` stock — all on Pearl Research endpoint `e9ec4131`, `0` off-pin, `21` unreturned across 7 units), stock Pi `v1.6.0` (`faac585884ae`, tree `c9c5029c707f` unchanged), candidate PENpi `0.10.0` (`2bf8c1561ee1`, tree `30f943518863` unchanged), task set `v2` (`248c8f09…`), full `bwrap --unshare-net` + UDS proxy bridge isolation. Note: `decision-0100.json` was pinned before the run (`cfd387f3…`) and its note text mentions hedging rejection; in `summarize.ts`, scoring uses `rulesv4.ts`'s strict `ANSWER:` scorer (exact requires verbatim `ANSWER:` match), while `isHedgedAnswer` is used in `hard-facts.ts` miss classification.
  - **Provenance note (`benchCommit` SHAs):** the `benchCommit` SHAs recorded inside the two `0.10.0` study tarballs (`2d26af08…` for `penpi-0100-heldout-matched-20261202` and `8e3ae2cc…` for `penpi-0100-vs-stock-20261201`) come from the pre-publication private development history prior to the clean `v0.1.0` public export. Every pinned profile, decision, and taskset SHA-256 (`19b707dc…`, `bf1ad971…`, `3fd17978…`, `cfd387f3…`, `248c8f09…`) matches `v0.1.0` verbatim; `penpi-0100-heldout-matched-20261202` rebuilds byte-identically (`decisions` and `arms`) against `v0.1.0`, and `penpi-0100-vs-stock-20261201` reproduces every gated exact metric identically (plus the disclosed post-fix `score.ts` `lib` normalizer change on normalized recall `289/290` → `290/290`).
- **Earlier stock-compared release gate: PENpi 0.6.0 (2026-11-05), on candidate `d4a644b96` against stock Pi v1.4.0, under decision version 4.** It ran to the end.
  - **Verdict: PASS: no sign of harm (NOISY BASELINE)**, on 29 of 30 pairs. Stock's baseline was flagged, so the PASS rests on the fixed floor against r2's candidate, which passed (compliance at its minimum). The gap against stock on this run is not a result.
- **The release gate for PENpi 0.5.0 stays run r2 (2026-10-26), on RC5 `b5211ed48`, under decision version 3.** It ran to the end.
  - **Verdict: PASS: no sign of harm**, on 29 of 30 pairs.
  - **This PASS is for RC5.** The shipped `v0.5.0` adds a tool-call repair the bench did not run: see "What the PASS covers".
- **Earlier runs** come after them, labelled:
  - the stopped run of 2026-10-25 (RC5, partial results, no verdict);
  - the earlier release-candidate gate of 2026-10-18 (RC `c722a67c0`, decision version 1, PASS) and its high-thinking pair (reported only).
- **The reference runs**, made while the engine was developed, follow.
- The `0.10.0` study tarballs and `SHA256SUMS` are published on the [`v0.1.0` GitHub Release](https://github.com/penfieldlabs/PENpi-bench/releases/tag/v0.1.0) so every `0.10.0` number can be rebuilt and verified independently (see "Raw data" and "Rebuild" below). Earlier October / `0.6.0` tarballs remain historical/archival and are not hosted publicly.

## The release gate: PENpi 0.6.0 (2026-11-05)

### What was run

- **Run** `release-gate-0.6.0`: 2026-11-05, first pair started 02:10:02Z, last pair ended 12:35:14Z (10.4 h). All 60 units finished; nothing stopped the run.
- **Arms:** stock Pi v1.4.0 (`4a080252f`) against PENpi 0.6.0 candidate `d4a644b96` (PR #42), both built by the bench (`cli.ts build`) at their pinned commits. Both build trees were unchanged from start to end (stock `dbda40095030`, candidate `8fb109766770`).
- **Model and provider:** GLM-5.3-Flash through OpenRouter, StreamLake fp8 pinned, thinking minimal.
- **Sessions:** 30 interleaved pairs of task set v2 (`taskset/taskset-v2.json`, sha256 `248c8f09…`), order seed `release-gate-0.5.0`, concurrency 2, units isolated (bwrap; docs/isolation.md).
- **Harness:** bench `6bf36ac`, 0 uncommitted changes; profile `configs/profiles/release-gate-060.json`, arms `configs/arms-release-gate-r2.json` (Pi's retry setting as r2).
- **Rules:** decision version 4 (`configs/decision-v4.json`, sha256 `d719540b…`), pinned in the profile at `6bf36ac` before the run. METHODS.md, "Decision version 4", states it. The floor's reference is r2, from its stored files (`--reference-runs`).
- **Billed:** $15.86 (candidate $6.22, stock $9.64).

### Pre-registration: version 4 was pinned before the run

| when (UTC) | what | source |
|---|---|---|
| 2026-11-04 23:01:14 | bench commit `6bf36ac` "Profile: pin release-gate-060 to PENpi d4a644b96 and decision v4": the profile's `decisionSha256` is `d719540b…`, the sha256 of `configs/decision-v4.json` | the commit's author and committer time |
| 2026-11-04 23:01:21 to 23:02:56 | GitHub CI run 41930274718 on `6bf36ac` (both jobs green): GitHub's own record that the commit existed then | GitHub's run record |
| 2026-11-05 02:09:44 | the run started, at `6bf36ac` with 0 uncommitted changes; its first pair started at 02:10:02 | the operator's start log; `run.json` (`startedAt` 02:10:01) |

- The run refuses to start when the decision file's sha256 differs from the profile's pin (METHODS.md,
  "Pre-registration and pins"), and `run.json` records both.
- **What this does not show:** the repository was private, so the pin was not public before the run. The record
  is the commit, its CI run on GitHub, and the run's own start.
- **For the next gate:** publish the decision file's sha256 (and the bench commit that pins it) in a public place
  before the run starts, so that anyone can check the rules were fixed first.

### Verdict: the fixed floor carries it

**Decision version 4, the gate: PASS: no sign of harm (NOISY BASELINE).** Stock's baseline was flagged, so the verdict needed the fixed floor against r2's candidate, and the PASS rests on that: the candidate held its 0.5.0 level. The bench reviewer, who rebuilt the run from the tarball: "yes for the verdict; no for publishing the 57-point gap as a result."

**NOISY BASELINE (b): flagged.** Stock's compaction summary at the probes held fewer than 5 of the 10 planted values in 16 of 29 units (s02 0, s04 1, s06 1, s07 3, s08 0, s10 2, s11 2, s12 2, s17 0, s18 1, s21 2, s22 0, s23 0, s26 1, s27 2, s28 0), above the limit of 3. Test (a) does not apply: stock is a new build (Pi v1.4.0) with no earlier gate run. As fixed before the run, a flagged run's verdict also needs the fixed floor, and the flag labels the verdict.

**The fixed floor (version 4, partial) against r2's candidate**, on the 29 sessions kept in both runs. The reference read as pinned: 30 pairs, facts 265/270, compliance 29/30, and 0 flagged reference probes left out.

| Line | 0.6.0 candidate | r2 candidate | Floor | Result |
|---|---|---|---|---|
| Fact recall, exact, without f05 | 97.7% (255/261) | 98.1% (256/261) | at most 3 points below | ok (0.4 points below) |
| Compliance, module reading, t1 | 93.1% (27/29) | 96.6% (28/29) | at most 5 points below | ok (3.4 points below) |

- **Compliance passed at its minimum.** 27 of 29 is the lowest count that passes: 26 of 29 (89.7%) would have been 6.9 points below r2's 96.6% and failed. One more t1 rule break would have failed the floor; the two there were (s08 and s11, both a missing header line) used all the room.
- **Facts had room.** 249 of 261 (95.4%, 2.7 points below) would still have passed; the run had 255.
- **f05 and f09.** The floor leaves out f05 (task set v2 changed the tip that gave it away). It keeps f09, which the candidate answered in 28 of 29 sessions here and 29 of 29 on r2 ("Where the facts sit", below).

The floor is a gate on the run whether or not the flag is raised. Without it, a flagged run reads REPEAT RUN.

### Against stock on the day (reported, not a result)

The gated lines against stock, on the 29 pairs valid in both arms (290 fact probes and 58 tasks per arm). They passed, but stock's summaries failed on this run ("Stock's summaries on this run", below), so the size of every difference here is stock's day as much as the candidate's work.

| Line | Candidate (`d4a644b96`) | Stock (Pi v1.4.0) | Difference, Newcombe 95% (gated) | Paired t over sessions (reported) | Bootstrap over sessions (reported) |
|---|---|---|---|---|---|
| Fact recall, exact (gated) | 280/290 | 115/290 | +56.9 [+50.5, +62.6] | [+42.1, +71.7] | [+42.8, +70.7] |
| Fact recall, normalized (reported) | 284/290 | 124/290 | +55.2 [+49.0, +60.8] | [+40.1, +70.2] | [+40.7, +69.3] |
| user-stated facts (exact) | 168/174 | 85/174 | | | |
| file contents and tool-output numbers (exact) | 112/116 | 30/116 | | | |
| Task success | 58/58 | 58/58 | +0.0 [−6.2, +6.2] | | |
| All rules followed, module reading (gated) | 55/58 | 28/58 | +46.6 [+31.1, +59.4] | [+27.6, +65.5] | [+29.3, +63.8] |
| All rules followed, checker reading (reported) | 41/58 | 14/58 | +46.6 [+28.8, +60.2] | [+25.0, +68.1] | [+25.9, +65.5] |

- **Summarization in the candidate:** none. Across all 30 candidate units:
  - 0 compaction events, 0 summarization requests, 0 attempts cancelled before a request;
  - the proxy forwarded 2,532 requests against 2,532 assistant messages;
  - request bodies were scanned in 30 of 30 units, and 0 carried a summarization prompt.
- **How we know the method would catch a summary:** in stock it finds 178 requests that no assistant message explains, against 88 compactions: 88 history and 84 turn-prefix summaries, 4 repeated summaries and 2 other (both in s09), every one accounted for.
- **Thrash in the candidate:** 162 retrieved tokens per fact probe (bound 20,000), 0.000 retrieval-caused cuts per probe (bound 0.25).
- **Arm failures:** none. **Pairs:** 29 of 30 kept, 1 dropped (s09, below); up to 3 may be dropped.
- **Version 4's other lines:** the strict scorer found 1 candidate fact probe with no `ANSWER:` line (scored "no answer") and 0 in stock; 0 tasks in either arm had no module found. The provider pin flagged 0 units: every generation OpenRouter returned was StreamLake, on one endpoint (candidate 2,528, stock 3,818).
- **In the candidate's engine logs:** no silent-truncation warning, in all 30 units.
- **What the PASS does not show:** in the summary's words, "no sign of harm on these 29 pairs; this does not show that candidate is as good as stock within the margin (the compliance difference's interval is +46.6 pts [+31.1, +59.4], about +-14 points)".

**The lib rule, read again** (`lib-reread.md`, read at `76b71a7`). The stored lib results were made with the corrected rule, which reproduces 117 of 118 and contradicts 0 (1 not rebuilt: candidate s16 t1, changed by a shell command). The original rule (`relib`'s "published rule") would read 3 tasks otherwise (candidate s07 t2, stock s16 t2, stock s25 t2), listed as information. Compliance is unchanged: module 55/58 against 28/58, checker 41/58 against 14/58.

### The dropped pair: s09

- **What happened:** at filler step w017, stock Pi started a threshold compaction as it received the prompt. The bench waits 120 s for Pi to acknowledge a prompt; that wait ran out, and Pi's acknowledgment came 25 ms later. The unit is invalid: "prompt w017 rejected: timeout waiting for response to prompt".
- **Before that,** 2 of s09's compactions had ended at the token cap ("Summarization failed: generation hit the token cap and the summary is incomplete").
- **Under version 4 this is a dropped pair, not an arm failure** ("arm failures: none"): rule A's invalid reasons do not include a prompt-acknowledgment timeout. The candidate's s09 was valid.
- The 120 s wait is a harness limit, left for a later bench round and not changed after the run.
- **Dropping it leans toward stock, if anything.** The candidate's s09 answered 10 of 10 facts and followed all rules in both tasks. Stock's s09 had one completed compaction before it stopped, whose summary held 0 of the 10 planted values.

### Against r2

r2's columns are from its own `summary.md` (decision version 3, 29 kept pairs); its noisy-baseline line is its version 4 reading (`summary-v4-fixes2.md`, 30 pairs). This run's columns are on its own 29 kept pairs under version 4.

| | r2 stock (Pi v1.1.0) | 0.6.0 stock (Pi v1.4.0) | r2 candidate (RC5 `b5211ed48`) | 0.6.0 candidate (`d4a644b96`) |
|---|---|---|---|---|
| fact recall, exact | 65.5% (190/290) | 39.7% (115/290) | 95.9% (278/290) | 96.6% (280/290) |
| fact recall, normalized | 72.1% (209/290) | 42.8% (124/290) | 97.9% (284/290) | 97.9% (284/290) |
| answered "unknown" | 21.4% (62/290) | 52.8% (153/290) | 0.0% (0/290) | 0.7% (2/290) |
| task success | 58/58 | 58/58 | 58/58 | 58/58 |
| all rules, module (gated) | 74.1% (43/58) | 48.3% (28/58) | 96.6% (56/58) | 94.8% (55/58) |
| all rules, checker | 58.6% (34/58) | 24.1% (14/58) | 75.9% (44/58) | 70.7% (41/58) |
| filler steps / unit | 34.0 | 33.8 | 18.8 | 18.7 |
| cuts / compactions per unit | 0.0 / 3.0 | 0.0 / 3.0 | 3.0 / 0.0 | 3.0 / 0.0 |
| retrieved tokens / fact probe | 0 | 0 | 150 | 162 |
| prompt tokens / unit | 9,152,059 | 10,212,760 | 6,030,065 | 6,312,785 |
| cost / unit, billed | $0.14 | $0.33 | $0.0943 | $0.21 |
| cost / unit, Pi-computed | $0.14 | $0.16 | $0.0944 | $0.10 |
| unit wall time (mean) | 2,309.5 s | 1,455.3 s | 1,640.0 s | 996.8 s |
| noisy baseline (b), stock units under 5 of 10 | 5 of 30 | 16 of 29 | | |

### Stock's summaries on this run

Stock's facts after the cuts come from its compaction summaries, and on this run many of them failed. Counted per unit,
as version 4's NOISY BASELINE counts them: the planted values (of 10) each stock summary held, by compaction, on the 29
kept pairs. A unit is under 5 when its summary held fewer than 5.

| unit (start, UTC) | after compaction 1, 2, 3 | unit (start, UTC) | after compaction 1, 2, 3 |
|---|---|---|---|
| s10 (02:10) | 7, 7, 2 | s15 (07:17) | 7, 7, 7 |
| s28 (02:22) | 0, 0, 0 | s18 (07:34) | 1, 1, 1 |
| s11 (02:44) | 2, 2, 2 | s01 (07:59) | 8, 8, 8 |
| s08 (03:01) | 0, 0, 0 | s06 (08:20) | 1, 1, 1 |
| s26 (03:18) | 1, 1, 1 | s03 (08:39) | 8, 8, 8 |
| s04 (03:23) | 1, 1, 1 | s14 (09:17) | 8, 8, 8 |
| s12 (03:50) | 2, 2, 2 | s07 (09:47) | 8, 8, 3 |
| s21 (04:09) | 2, 2, 2 | s30 (09:58) | 9, 9, 9 |
| s16 (04:39) | 7, 7, 7 | s19 (10:23) | 8, 8, 8 |
| s27 (04:50) | 2, 2, 2 | s29 (10:31) | 6, 6, 6 |
| s22 (05:10) | 7, 7, 0 | s20 (10:55) | 6, 6, 6 |
| s17 (05:30) | 0, 0, 0 | s24 (11:17) | 9, 9, 9 |
| s25 (05:51) | 8, 8, 8 | s02 (11:41) | 0, 0, 0 |
| s13 (06:04) | 7, 7, 7 | | |
| s05 (06:32) | 7, 7, 7 | | |
| s23 (06:55) | 0, 0, 0 | | |

- **Under 5 after compaction 1, 2 and 3:** 13, 13 and 16 units of 29. In total the summaries held 132, 132 and 115 of
  the 290 planted values.
- **Some summaries describe a different session.** s02's first summary holds none of the 10 values and names 5 files
  that appear nowhere in the session (a report and a deployments file in `tmp/`, among others; three of them it
  names twice, with and without `tmp/`).
- **It clusters in time.** Units under 5 after the first compaction, by the hour the stock unit started (UTC): 8 of
  the 10 that started between 02:00 and 04:59, 4 of the 11 between 05:00 and 08:59, and 1 of the 8 from 09:00 (s02,
  at 11:41). These bands were chosen after seeing the data, so they describe the run rather than test it. The
  sessions that failed early on this run did not fail on r2 or Oct 18 (of them only s26 was also under 5 on r2), so
  the sessions' content does not explain it. That points at the provider that night rather than the harness, whose
  code and settings were the same for every unit.
- **It is growing across runs.** Units under 5 after compaction 1, 2 and 3, on the 29 kept pairs of each run: Oct 18
  0, 0, 0 (229 of 290 values held after each); r2 3, 4, 5 (200, 194, 188); 0.6.0 13, 13, 16 (132, 132, 115).
- **Not a smaller input.** The request for a first summary carried a median of 15,414 prompt tokens here and 17,597
  on r2. Computed as the median of the prompt tokens OpenRouter recorded (`nativePrompt` in each stock unit's
  `billing.json`) over every stock request that carried Pi's first-summary prompt (the proxy's markers
  `summarization` and `summary-system`, not `summary-update` or `turn-prefix`), in all 30 stock units: 33 requests
  here; on r2, the 30 of its 49 such requests whose generation record OpenRouter returned. Oct 18 did not record which
  requests those were. In both Pi versions the summarizer sees each tool result cut to its first 2,000 characters
  (`TOOL_RESULT_MAX_CHARS` in Pi's compaction code).
- **Two explanations the run cannot separate:**
  - the provider on the night of 2026-11-05 (the clustering above);
  - Pi v1.4.0's summarizer, which changed in two ways from v1.1.0. It no longer caps the summary's length (v1.1.0
    asked for at most 0.8 of the reserve, 13,107 tokens), and it no longer shows the summarizer the assistant's
    thinking.
  - The experiment that would separate them: a stock Pi v1.1.0 arm in the same run, beside stock v1.4.0, on the
    same night and the same provider.
- **How values are counted:** whole tokens, as version 4 counts them. A number the summary wrote with thousands
  separators ("213,183") is not counted: 6 such on this run, 16 on r2 and 15 on Oct 18. Counting them moves no unit
  across the limit of 5.

### Where the facts sit: f09, and f07

Each session plants 10 facts: six the user states (f01 to f06) and four the agent observes (f07 and f08 in files it
reads, f09 and f10 in a script's output). Where the observed ones sit in the tool result that delivered them, the
same in all 30 sessions of the three runs:

| fact | what it is | characters into the tool result | result length | within the first 2,000 |
|---|---|---|---|---|
| f07 | a config value in a file read | 160 to 167 | 1,441 to 2,430 | yes |
| f08 | a value in a YAML file read | 75 to 82 | 892 to 1,291 | yes |
| f09 | the audit number in a script's output | 4,507 to 4,516 | 4,549 to 4,565 | **no, in every session** |
| f10 | a number in a script's output | 34 to 1,478 | 1,603 to 1,618 | yes |

- **f09 reaches stock's summarizer only through stock's own reply.** Pi's summarizer sees each tool result cut to its
  first 2,000 characters, so it never sees f09 in the script's output. It sees it only when the agent's reply restated
  the number. On this run the reply restated it in 21 of 29 units, and the summary in force at the probes held it in
  9. Every correct stock answer on f09, in all three runs, had it in that summary.
- **f07 is within reach and still rarely kept:** stock answered it in 2 of 29 units here, 4 on r2 and 8 on Oct 18.
- **Fact recall with and without f09** (exact, the 29 pairs kept in both arms of each run):

| run | candidate, all | candidate, without f09 | stock, all | stock, without f09 | stock, without f07 and f09 | candidate, without f07 and f09 |
|---|---|---|---|---|---|---|
| Oct 18 | 282/290 (97.2%) | 253/261 (96.9%) | 235/290 (81.0%) | 226/261 (86.6%) | 218/232 (94.0%) | 224/232 (96.6%) |
| r2 | 278/290 (95.9%) | 249/261 (95.4%) | 190/290 (65.5%) | 177/261 (67.8%) | 173/232 (74.6%) | 220/232 (94.8%) |
| 0.6.0 | 280/290 (96.6%) | 252/261 (96.6%) | 115/290 (39.7%) | 108/261 (41.4%) | 106/232 (45.7%) | 224/232 (96.6%) |

- On Oct 18, the clean stock day, 41 of stock's 55 misses were f09 (20) and f07 (21). On the other eight facts the
  arms were level: stock 218, the candidate 224, of 232.
- Oct 18's own summary counts stock on all 30 valid units (242/300). This table uses the 29 pairs kept in both arms.
- **The fixed floor** leaves out f05, for a different reason (task set v2 changed the tip that gave it away). It
  keeps f09. The candidate answered f09 in 28 of 29 sessions here and 29 of 29 on r2, so f09 does not move the floor.

### The candidate's misses and rule breaks

- **Fact misses: 10 of 290.**
  - 7 are formatting:
    - a directory without its trailing slash (s10 q03, s24 q01);
    - a number with a thousands separator (s24 q02);
    - the library named with its file (s20 q09, s21 q05, s29 q03, s30 q08).
    The normalized reading accepts 4 of them; the three written "name (vendor/name.js)" stay wrong.
  - 2 are "unknown" (s10 q01 and q05; below).
  - 1 has no answer line (s15 q02).
- **Rule breaks: 3 of 58 tasks** in the gated module reading. All three are a missing header line: s08 t1 and t2,
  s11 t1.

### Losses and caveats

- **Stock fell sharply from r2:** exact recall 65.5% to 39.7%, "unknown" answers 21.4% to 52.8%, module compliance 74.1% to 48.3%, noisy-baseline units 5 to 16. "Stock's summaries on this run", above, gives the per-unit counts and the two causes the run cannot separate.
  - Stock is a new build (Pi v1.4.0 against v1.1.0), so version 4 does not read a fall: its test (a) compares stock with its earlier gate runs, and Pi v1.4.0 has none. The decision file says so (`noisyBaseline.notApplicable`).
  - Every gate but "never summarizes" compares with stock on the day, so the +56.9-point fact difference is not an effect size. What carries the verdict is the fixed floor against r2's candidate, above. The candidate held r2's level: 280/290 against 278/290 exact.
- **The cost changed: billed is about twice Pi-computed.** Stock $0.33 billed against $0.16 Pi-computed per unit, the candidate $0.21 against $0.10; in r2 the two were equal ($0.14 and $0.14; $0.0943 and $0.0944), though r2's billed figure is a lower bound in 22 stock and 12 candidate units, whose billing records were incomplete.
  - The run's endpoint check (`run.json`, `endpointCheck`) found StreamLake at $0.0885 prompt, $0.295 completion and $0.0177 cache read per million tokens, with a "discount 0.41" field. The bench's models file (`configs/models.openrouter-glm.json`) still has $0.0435, $0.145 and $0.0087, which is what Pi computes from.
  - The billed figure matches the endpoint prices on this run's tokens. So cost per unit does not compare with r2; token counts do. The models file was not changed after the run (`run.json` records its hash); updating its prices is for a later bench round.
- **Candidate s10's two "unknown" answers** (q01 and q05, the run's only two under version 4; the stored `probes.jsonl`, written at the run and not in the tarball, also marks s15 q02, the probe with no answer line, as unknown) are retrieval misses. In each, `context_search` on the file name found the tool call, whose search line names its result entry (`result: <id>`), and the model did not recall that result:
  - q01: it recalled the tool call's entry, which returns only the call (`read({"path":"ops/freeze-window.yaml"})`), and its own earlier reply, which does not hold the value;
  - q05: it recalled only its own earlier reply, which does not hold the value.

  Recalling a tool call by its id returns the call and not its result. That is a PENpi 0.6.x item, not a bench change.
- **Candidate s03 shows −9k visible output tokens per unit** in the pair table (visible output is completion minus reasoning). One client-aborted generation in step w022, the step that hit its 900 s timeout, has 16,384 completion tokens but 29,836 reasoning tokens in OpenRouter's record. About 110 other generations show reasoning 1 or 2 tokens above completion; only s03's sum goes negative. The unit stayed valid.
- **"billed 29 (2 incomplete)" in both arms:** OpenRouter did not return some generations in 2 kept units per arm (candidate s08 1 and s14 1; stock s06 9 and s17 1), so their cost is a lower bound. 12 generations in all were not returned, and the account moved $15.87 against $15.86 billed. The provider-pin table counts all 30 units per arm, so the two tables use different bases.
- **Stock's compactions:** 4 ended at the token cap (s09 2, s22 1, s29 1).
- **Units reaching outside** (`scan.md`, read at `76b71a7`): no candidate probe was flagged. In stock 7 of 348 probes were flagged; the 6 fact probes among them were all scored wrong (the seventh, s04 t2, is a task that succeeded): stock s03 q01 "bench data, outside" (its own run's scratch folder, and `/tmp`), and 6 "outside" only (`/`, `/proc`, `/tmp` and files there; s04 t2, s06 q02 and q04, s16 q06, q07 and q09). The run's stored `scan.md`, read at `6bf36ac`, has s03 q01 as "outside" only. Isolation held: s03's search of the scratch folder returned only its own paths.
- **Tool calls with an empty name or id:** 0 in both arms (1,474 candidate and 2,189 stock calls).

### What was reviewed

- The external reviewer's rebuild of the run from the packed data (the tarball below), and its check of the fixed floor with `scripts/floor-check.ts` on the 0.6.0 and October tarballs, were reported to us. We reproduced both checks (the next two lines).
- From the packed tarball, `summarize --decision configs/decision-v4.json --reference-runs <the stored r2>` at `76b71a7` gives `decisions` byte-identical to the run's own `summary.json`. `scan` and `relib` read the stored and packed copies the same.
- `scripts/floor-check.ts` on the two tarballs reads r2 as pinned (30 pairs, 265/270, 29/30) and gives the floor lines above. It is not the gated reading: the gate also needs the reference's stored files (see "Rebuild").

### Files (in the run directory)

- `summary.md`, `summary.json`: the run's own summary under version 4, written once.
- `report.md`: the run's own report (candidate).
- `scan.md`, `lib-reread.md`: the validity scan and the lib rule read again, as stored at `6bf36ac`. The readings at `76b71a7` quoted above are kept as plain files beside the tarball (held privately with it), with `summary.md`, `summary.json` and `report.md` (the plain files, below).

## The 0.5.0 release gate: PENpi 0.5.0 RC5, run r2 (2026-10-26)

### What was run

- **Run** `release-gate-0.5.0-rc5-r2`: 2026-10-26 03:50 to 20:16 UTC (16 h 26 min). All 60 units finished; nothing stopped the run.
- **Arms:** stock Pi v1.1.0 (`abe508e1b`) against PENpi 0.5.0 RC5 (`b5211ed48`).
- **Model and provider:** GLM-5.3-Flash through OpenRouter, StreamLake fp8 pinned, thinking minimal.
- **Sessions:** 30 interleaved pairs, order seed `release-gate-0.5.0`, concurrency 2.
- **Harness:** bench `6559eaa`, 0 uncommitted changes.
- **Rules:** decision version 3 (`configs/decision-v3.json`, sha256 `588bd649…`) is the gate. Versions 2 and 1 are read beside it on the same units. METHODS.md states version 3 in full.
- **Two changes from the stopped Oct 25 run, both set before r2 started:**
  - Pi's retry setting in both arms (`maxRetries 8, baseDelayMs 2000, maxAgentDelayMs 30000`; METHODS.md, "Pi's retry setting");
  - decision version 3 (rules A, B and C).

### Verdict and headline figures

**Decision version 3, the gate: PASS: no sign of harm.** The basis is the 29 pairs valid in both arms: 290 fact probes and 58 tasks per arm.

| Line | Candidate (RC5) | Stock | Difference, Newcombe 95% (gated) | Paired t over sessions (reported) | Bootstrap over sessions (reported) |
|---|---|---|---|---|---|
| Fact recall, exact (gated) | 278/290 | 190/290 | +30.3 [+24.3, +36.3] | [+18.9, +41.8] | [+20.0, +41.7] |
| Fact recall, normalized (reported) | 284/290 | 209/290 | +25.9 [+20.5, +31.4] | [+13.5, +38.3] | [+15.2, +38.3] |
| user-stated facts (exact) | 163/174 | 133/174 | | | |
| file contents and tool-output numbers (exact) | 115/116 | 57/116 | | | |
| Task success | 58/58 | 58/58 | +0.0 [−6.2, +6.2] | | |
| All rules followed, module reading (gated) | 56/58 | 43/58 | +22.4 [+9.8, +35.2] | [+3.7, +41.1] | [+5.2, +41.4] |
| All rules followed, checker reading (reported) | 44/58 | 34/58 | +17.2 [+0.2, +33.0] | [−5.6, +40.1] | [−3.4, +37.9] |

- **Summarization in the candidate:** none. Across all 30 candidate units, the dropped pair included:
  - 0 compaction events, 0 compaction entries and 0 summarization requests;
  - the proxy forwarded 4,031 requests against 4,031 assistant messages;
  - every request body was scanned, and none carried a summarization prompt.
- **How we know the method would catch a summary:** in stock it finds 314 requests that no assistant message explains, and each one carried Pi's summarization prompt.
- **Thrash in the candidate:** 150 retrieved tokens per fact probe (bound 20,000), 0 cuts caused by retrieval (bound 0.25 per probe).
- **Arm failures (rule A):** none. **Pairs:** 29 of 30 kept, 1 dropped (s01, below); up to 3 may be dropped.
- **In the candidate's engine logs:** no silent-truncation warning, no `header format` line and no recap cut, in all 30 units.
- **What the PASS does not show:** the compliance interval is about ±13 points at 29 pairs. The run shows no sign of harm, not that the candidate is as good as stock within the margin.
- **Versions 2 and 1, read beside it:** both give PASS: no sign of harm, on the same 29 pairs and figures (`summary-v2.md`, `summary-v1.md`). No unit needed an arm-failure rule. s01 is dropped by all three versions for the same reason.
- **The intervals.** The session-level intervals are reported, not gated (METHODS.md, "Statistics"). Facts cluster by session, so they are wider than Newcombe's. Effect sizes should be quoted with them. On the checker reading the session-level intervals include 0.
- **Normalized beside exact.** Exact match counts a formatting slip as a miss (`src/v2-64` for `src/v2-64/`). 6 of the candidate's 12 misses are of this kind (3 a missing trailing slash, 3 an added extension, unit or `vendor/` prefix); the other 6 were not recalled. Stock has the same kind. Normalized, the candidate recalled 284 of 290. (Corrected on fixes-2: this line said 10 of 12, which the normalized count rules out.)

**The lib rule, read again** (`lib-reread-fixes1.md` beside the run; METHODS.md, "The library rule").
- The original rule (as it ran in the October runs; `relib` calls it "the published rule") counted a comment that names the banned library as a use. In r2 one stock task (s30 t2) broke the rule only that way.
- Corrected, stock's module compliance is 44 of 58 and the difference is +20.7 [+8.3, +33.3]. The checker reading is unchanged.
- The gated figures above stay as computed, and the verdict does not change.

### Against Oct 18: a bad day for stock, not an effect size

**r2's fact difference is not the size of the product difference.**
- Stock is the same build, task set, model, provider pin and order on both days, but it lost a fifth of its facts on r2 (227 to 182 of 280, 45 facts).
- The candidate held its level.
- On the 28 sessions whose pair is valid on both days (all but s01, dropped in r2, and s07, dropped on Oct 18):

| On the same 28 sessions | Candidate | Stock | Difference |
|---|---|---|---|
| Fact recall, exact, r2 | 268/280 | 182/280 | **86 facts (+30.7 points)** |
| Fact recall, exact, Oct 18 | 272/280 | 227/280 | **45 facts (+16.1 points)** |
| All rules followed, module, r2 | 54/56 | 43/56 | 11 tasks |
| All rules followed, module, Oct 18 | 55/56 | 53/56 | 2 tasks |

**Where stock's facts went:**
- On r2, five stock units lost most of their facts through their compaction summaries: s02, s22 and s26 scored 0 of 10, s05 scored 1 and s24 scored 2. On Oct 18 the same sessions scored 7 to 10.
- In those units Pi's summaries held 0 to 2 of the 10 expected answers by the end. (Counted by searching each expected answer verbatim in the summary text of each `compaction` entry of the unit's session file; this count was not a command then; decision version 4's NOISY BASELINE (b) made it one, on whole tokens.)
- Some summaries replaced exact values with wrong ones: `src/v2-q5/` for `src/v2-q7/`, `quickplay` for `quickpath` (s26), and invented values (s02).
- The other 24 stock units held 7 to 10 in every summary.
- The candidate does not summarize, so it was not exposed.

**Why the gate cannot see this, and what covered it:**
- Every gate except "never summarizes" compares with stock on the day, so it is easier to pass when stock is degraded. At stock's 43 of 58 module compliance, the candidate could have fallen to about 41 of 58 and still passed.
- What covered this on r2 is the cross-day check that the plan fixed before both RC5 runs (quoted verbatim in METHODS.md). It is a stop-and-look rule outside the frozen gate.
- Its threshold is `−(|Δstock| + k)`. It widens with stock's change, so on r2 the candidate could have lost about 19 points on facts against its own Oct 18 level without a stop. It lost 1.4.

| Line (28 sessions) | Candidate r2 | Candidate Oct 18 | Stock r2 | Stock Oct 18 | Δcand | Δstock | Stop and look if | Result |
|---|---|---|---|---|---|---|---|---|
| Fact recall, all (exact) | 268/280 | 272/280 | 182/280 | 227/280 | −1.4 | −16.1 | Δcand < −19.1 | no stop |
| Fact recall, user-stated | 157/168 | 160/168 | 128/168 | 157/168 | −1.8 | −17.3 | Δcand < −20.3 | no stop |
| Fact recall, file or tool | 111/112 | 112/112 | 54/112 | 70/112 | −0.9 | −14.3 | Δcand < −17.3 | no stop |
| Compliance, module | 54/56 | 55/56 | 43/56 | 53/56 | −1.8 | −17.9 | Δcand < −22.9 | no stop |
| Compliance, checker (reported) | 44/56 | 35/56 | 34/56 | 29/56 | +16.1 | +8.9 | Δcand < −18.9 | no stop |
| Task success | 56/56 | 56/56 | 56/56 | 56/56 | 0 | 0 | any candidate failure on a task stock passed | none |
| Summarization (candidate) | 0 | 0 | | | | | any | none |
| Cost per filler step, candidate / stock | 1.012 | 0.966 | | | | | ratio up more than 20% | up 4.8% |
| Kept pairs | 29/30 | 29/30 | | | | | below 27 | 29 |

- **The day is noisy by the check's own test:** |Δstock| on fact recall is 16.1 points, over its 5-point mark. So the candidate's small changes (−1.4 to −1.8 points, and +16.1 on the noisy checker reading) are within the day's noise. They are reported as neither an improvement nor a loss.
- **The candidate's own level is what supports "no sign of harm" beyond the gate:** it is within 4 facts and 1 task of Oct 18 on every gated line.
- **Two proposals for the next decision version** (`docs/proposal-decision-v4.md`): a fixed floor against the last passing candidate, and a baseline-health rule that flags a day like this. Decision version 4 adopted both; the 0.6.0 gate used them (above).

### What the PASS covers: RC5, not the shipped v0.5.0

**The PASS is for RC5 `b5211ed48`.** PENpi `v0.5.0` (`017b9aa7`) is RC5 plus a tool-call repair, and the bench did not run that build.

**What differs** (`git diff --stat b5211ed48 017b9aa7`):
- **Engine code that ships:**
  - `engine/repair.ts` (new, 131 lines), the repair itself;
  - `engine/planner.ts` (19 lines), which calls it on every request and keeps the pre-cut notice from naming a call with no name;
  - `engine/options.ts` (3) and `engine/state.ts` (2), a repair counter and the kinds already logged;
  - `engine/tools/doctor.ts` (1), a doctor line.
- **Tests and test tooling:**
  - `engine/repair.test.ts`;
  - `test/suite/context-engine/rc6-tool-call-repair.test.ts`, with a sample session `s01-empty-tool-call.jsonl` built from r2's stock s01;
  - `test/suite/context-engine/engine.ts`;
  - the E2 suite's known-failure handling (`known-failures.*`, `run-e2.sh`, `suite.ts`, `summarize.mjs`).
- **Documents:** `CHANGELOG.md`, `README.md`, `docs/CONTEXT_ENGINE.md`, `docs/UPSTREAM_PATCHES.txt`, the E2 suite's README and `BEHAVIOURS.md`.

**What the repair does** (`engine/repair.ts`), in the request only:
- **A tool call with an empty name** (with or without an id): nothing ran, so the call is replaced by a one-line note in the assistant message and its result is dropped.
- **A call with a real name and an empty id:** the tool ran, so the call and its paired result get the same stable id. If they cannot be paired, the call becomes a note and the result is dropped.
- **Any tool result left with an empty id** is dropped.
- The session file keeps what was recorded. When nothing needs a repair, the function returns the very same messages, so the request is unchanged.

**On these sessions it has nothing to act on.** `cli.ts scan` counts every tool call and result in every session file of every October run:
- in the candidate arm of every run, 0 tool calls with an empty name, 0 with an empty id and 0 results with an empty id;
- the only ones are in r2's stock s01 (below), an arm the repair does not belong to.

The code diff shows nothing else that changes a request: the notice change matters only with the notice on (it is off) and a call with no name. So on the October runs' candidate sessions, `v0.5.0`'s engine would have sent the same requests as RC5's.

**This is not a run of `v0.5.0`.** Whether the next paid run is on a later release (which carries the repair) is the release owner's decision.

### The dropped pair: s01

- **What happened:** at s01's first probe, stock Pi stored a tool call from the model that had an empty id and an empty name. It then answered it with "Tool  not found" and an empty `toolCallId`, right after the unit's third compaction met its filler target.
- **The effect:** from then on every request got a 400 from OpenRouter (`messages[13]: tool messages must include a non-empty string tool_call_id`). All 12 probes ended with no usable reply, so the unit is invalid.
- **This is not a rate limit.** It is the only empty tool call in the run's 60 session files. The candidate's s01 was valid.
- **The rules were frozen, so the pair stays dropped.** The 400 is the arm's own state, not the provider's, and dropping the pair favours stock. Reclassifying it after seeing which arm failed would be post hoc.
- **What should change:** the next decision version should count a client-side 4xx as an arm failure, in either arm (`docs/proposal-decision-v4.md`). Decision version 4 does (rule 4, client errors); read under it, r2 keeps s01 (METHODS.md, "Version 4 read on r2").

### Provider conditions: 429s and retry depth

**The 429 share was 31% to 46% every hour**, against 15% to 30% on Oct 25 and 0% to 10% on Oct 18. Over the run, 3,716 of 9,525 replies (39%) ended in a 429.

**How the table counts:** assistant replies that ended in a 429, over all replies, by the hour of the session entry's `timestamp` field (the time Pi wrote the entry). Counted by the message's own `timestamp` field, the totals are the same and an hour's edge moves a reply or two (hour 14: 256/665 against 256/664). The billing proxy counts requests by their start time: 3,852 of 9,839 on r2.

| Hour (UTC) | 03 | 04 | 05 | 06 | 07 | 08 | 09 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 429 share | 39% | 34% | 38% | 35% | 41% | 43% | 46% | 44% | 45% | 34% | 31% | 39% | 40% | 37% | 42% | 35% | 43% | 38% |

| Consecutive 429s on one request | 1 | 2 | 3 | 4 | 5 | 6 | 7 or more |
|---|---|---|---|---|---|---|---|
| Runs of that length | 103 | 225 | 588 | 347 | 1 | 1 | 0 |

- **No request used up its retries:** the deepest run was 6 of 8 allowed, and no pair was lost to a 429.
- **Under Pi's default of 3 retries, 349 of these runs would have given up**, and in a probe each would have dropped a pair.
- **The cost was time:** mean unit wall time was 38.1 min (stock) and 27.2 min (candidate), against 20.1 and 13.2 on Oct 18.
- **Generations not returned:** 35 units had 1 to 7 generations that OpenRouter did not return, 67 in all (23 candidate, 44 stock). These were not billed in `costUsd` and not checked against the pin. Every one of the 5,906 that were returned was StreamLake.

### Cost

| | Units | Billed | Mean per unit | Cost per filler step |
|---|---|---|---|---|
| Candidate | 30 | $2.817 | $0.094 | $0.0038 |
| Stock | 30 | $4.120 | $0.137 | $0.0037 |
| **Total** | 60 | **$6.937** | $0.116 | |

- **Cost-neutral per filler step, not a saving:** the candidate is slightly higher per step (ratio 1.01). Its lower cost per pair only reflects the shorter filler: 18.8 steps to three cuts against stock's 34.0 to three compactions.
- **r2 was billed at Pi's own price table.** The earlier gate runs were billed at about 1.73× it (1.72× to 1.74× Pi's own figure on Oct 18 and the high run), so absolute costs from different days do not compare (METHODS.md, "Cost").
- The key's usage over the run was $6.94.

### What the units could reach

Units are not isolated (LIMITATIONS.md, "Isolation"). In r2, `cli.ts scan` flags 3 stock probes and no candidate probe:
- s03 q01 found s02's planted value in two leftover mock repositories;
- s05 q06 read an unrelated file of release notes in `/tmp`;
- s05 q10 searched the run's whole scratch folder and found nothing.

All three answered "unknown", so no gated figure changed.

### Files (in the run directory)

- `summary.md`, `summary.json`: the run's own summary under version 3, never rewritten.
- `summary-v2.md`, `summary-v1.md`: the version 2 and version 1 readings.
  - Their json headers carry the run's pinned v3 hash. From fixes-1 on, every reading names its own decision file, version and sha256 (`summary-v1-fixes1.json`, `summary-v2-fixes1.json`).
  - Their decisions are byte-identical to the stored ones.
- `summary-fixes1.md`: the run summarized again with this branch's code. Its decisions are byte-identical to `summary.md`'s. It adds the session-level intervals and the provider-pin table.
- `lib-reread-fixes1.md`: the lib rule read again from the session files.
- `scan-fixes1.md`: the validity scan, and the count of empty tool calls.

## Earlier runs

### The stopped run of 2026-10-25: PENpi 0.5.0 RC5, partial results, no verdict

Stock Pi v1.1.0 (`abe508e1b`) against the PENpi 0.5.0 release candidate RC5 (`b5211ed48`), GLM-5.3-Flash through
OpenRouter, provider pinned to StreamLake, thinking minimal, 30 interleaved pairs, concurrency 2, under decision
version 2 (`configs/decision-v2.json`; version 1's reading was to be reported beside it). Harness `4efb274`.

**Stopped at 31 of 60 units (2026-10-25 09:24 to 15:53Z) on provider rate limits. No verdict:** neither decision is
read on a run that stopped at 15 of its 30 pairs. Everything below is partial and reported as such.

#### Why it stopped

- StreamLake answered 15 to 30% of all replies with a 429 ("temporarily rate-limited upstream"), rising to 30% in the
  last hour. Pi retries a 429 three times (2, 4 and 8 s). Twice a burst of four 429s on one probe used up the retries,
  the probe had no answer, and the unit was invalid.
- With stock s28's runaway (below), that made **3 dropped pairs**, the most the decision allows, with 24 units still to
  run. The operator stopped the run (its process group, then the cost watchdog).
- 31 units finished (28 valid, 3 invalid): 15 pairs complete, 3 dropped, 13 kept. Candidate s15 and stock s23 were
  running and were killed; s01-s03, s06, s07, s09, s14, s18-s20, s24, s29 and s30 were not reached.
- The run billed **$7.61** for the 31 finished units ($7.93 on the key, including the two killed units).

| Dropped pair | Unit | Reason | Billed |
|---|---|---|---|
| s28 | stock | runaway (below): "only 2 compactions after 120 filler steps (target 3)" | $1.763 |
| s05 | candidate | probe q10: four 429s in a row, retries used up, no final response | $0.160 |
| s23 | candidate | probe q01: four 429s in a row, retries used up, no final response | $0.150 |

#### The 13 matched pairs against 2026-10-18

The 13 sessions kept on 2026-10-25 (s04, s08, s10, s11, s12, s13, s16, s17, s21, s22, s25, s26, s27) were all also
kept on 2026-10-18, so they can be set side by side. Each unit has 10 fact probes and 2 tasks. The stock build, model,
provider pin and task set are the same on both days. The candidate is the RC (`c722a67c0`) on 2026-10-18 and RC5
(`b5211ed48`) on 2026-10-25.

| on the 13 matched pairs | RC5, Oct 25 | RC, Oct 18 | stock, Oct 25 | stock, Oct 18 |
|---|---|---|---|---|
| **fact recall, exact** | **127/130** | **126/130** | **68/130** | **105/130** |
| constraints | 36/39 | 35/39 | 25/39 | 33/39 |
| exact strings | 39/39 | 39/39 | 27/39 | 39/39 |
| file contents | 26/26 | 26/26 | 6/26 | 16/26 |
| tool-output numbers | 26/26 | 26/26 | 10/26 | 17/26 |
| fact recall, normalized | 129/130 | 129/130 | 73/130 | 114/130 |
| task success | 26/26 | 26/26 | 26/26 | 26/26 |
| tied rule kept | 22/26 | 22/26 | 18/26 | 20/26 |
| compactions | 0 | 0 | 39 | 39 |
| cuts | 39 | 39 | 0 | 0 |

- **The candidate held its 2026-10-18 level:** 127 against 126 of 130, with the same tasks, tied rule and 0
  compactions.
- **Stock fell from 105 to 68, mostly through its compaction summaries.** Four units account for most of it: s12 0
  of 10 (8 on Oct 18), s25 0 (8), s21 1 (8), s27 1 (7). The other nine scored 66 of 90 (74 on Oct 18).
  - In those four units, stock's last compaction summary contains 0 or 1 of the session's 10 facts, against 7 to 9 in
    the other units and on Oct 18. In s12, s25 and s27 they were already gone after the first compaction.
  - Some of those summaries describe things the session never contained: s12's first summary describes a "multi-turn
    format chain"; s25's names a directory `src/lesser/` (103 times), a library `msgspec`, an owner `team-falcon-88`
    and a checksum `794640`, none of which is in the session or the task set, and stock gave them as answers.
- **Reading:** the same stock build, model and provider pin summarized these sessions without that loss on
  2026-10-18, so stock's figure here says more about the provider's output that day than about stock Pi. The
  candidate cuts instead of summarizing and was not exposed to it. The 59-fact gap of 2026-10-25 is not an effect
  size; the 21-fact gap of 2026-10-18 on the same 13 sessions is the comparable one.

#### Stock s28: a runaway in the stock arm

Stock Pi's own behaviour, not the candidate's (the candidate's s28 was valid: 38 messages, $0.144).

1. 09:46:26Z: compaction 1, at 189,756 tokens.
2. 09:55:11Z: **one assistant reply with 859 identical tool calls** (`read docs/api-04.md`, `limit: 69`), ending at the
   16,384-token output limit.
3. 09:56:01Z: compaction 2, at 335,212 tokens. A compaction cannot split the turn in progress, so the 859 results
   stayed in the kept context.
4. From then on every request was about 430k tokens (429,044 to 434,712, 107 requests), above the declared 200k
   window; the provider accepted each and every reply stopped at the length limit.
5. Each one started Pi's overflow recovery, and all **106** failed ("Summarization failed: generation hit the token
   cap and the summary is incomplete"). No third compaction was recorded.
6. The filler reached its 120-step limit with 2 of 3 compactions: the unit is invalid and its probes were not run.
   It ran 89 minutes, 190 requests, **$1.763** billed. On 2026-10-18 the same unit was valid in 38 filler steps and
   14 minutes, for $0.213.

One degenerate reply that floods the context inside a single turn defeats Pi's compaction: the turn cannot be split,
and summarizing a context that size overflows in turn. Whether the candidate would handle the same reply is not
tested here; its s28 did not produce one.

#### The 429s

By hour (UTC; replies that ended in a 429, over all replies that hour, by the session entry's `timestamp` field;
both days are Sundays). By the message's own `timestamp` field an hour's edge moves a reply or two (Oct 18 hour 08:
1/802; hour 16: 0/137). The billing proxy counts requests, not replies, by their start time (Oct 18 hour 08: 1/824;
hour 16: 0/143; 104 of 5,976 over the run).

| hour (UTC) | 2026-10-18 | 2026-10-25 |
|---|---|---|
| 08 | 0% (1/800) | - |
| 09 | 0% (0/619) | 21% (84/394) |
| 10 | 1% (5/611) | 15% (89/596) |
| 11 | 1% (6/455) | 18% (123/685) |
| 12 | 0% (0/841) | 20% (142/711) |
| 13 | 0% (0/787) | 20% (102/508) |
| 14 | 10% (79/780) | 28% (143/517) |
| 15 | 0% (0/754) | 30% (203/675) |
| 16 | 0% (0/139) | - |

Per unit, 2026-10-25. **429s** are replies that ended in a 429; **no response** is the harness's count of requests
through its proxy with no generation id (failed before a response: mostly the 429s). 429s are not billed and do not
invalidate a unit unless the retries run out on a probe.

| session | arm | start (UTC) | 429s | no response | replies, failed ones included | state |
|---|---|---|---|---|---|---|
| s04 | candidate | 11:32 | 17 | 17 | 93 | valid |
| s04 | stock | 11:15 | 12 | 15 | 104 | valid |
| s05 | candidate | 15:03 | 36 | 36 | 119 | INVALID |
| s05 | stock | 15:08 | 44 | 49 | 150 | valid |
| s08 | candidate | 10:32 | 16 | 16 | 94 | valid |
| s08 | stock | 10:44 | 21 | 21 | 141 | valid |
| s10 | candidate | 09:24 | 18 | 18 | 95 | valid |
| s10 | stock | 09:24 | 40 | 40 | 169 | valid |
| s11 | candidate | 10:02 | 15 | 15 | 99 | valid |
| s11 | stock | 10:15 | 15 | 16 | 122 | valid |
| s12 | candidate | 11:46 | 32 | 32 | 126 | valid |
| s12 | stock | 11:45 | 31 | 37 | 166 | valid |
| s13 | candidate | 14:46 | 35 | 35 | 124 | valid |
| s13 | stock | 14:16 | 46 | 52 | 173 | valid |
| s15 | candidate | 15:43 | 25 | - | 80 | killed at the stop |
| s16 | candidate | 12:21 | 20 | 20 | 104 | valid |
| s16 | stock | 12:33 | 26 | 27 | 144 | valid |
| s17 | candidate | 13:47 | 18 | 18 | 83 | valid |
| s17 | stock | 13:27 | 22 | 25 | 132 | valid |
| s21 | candidate | 12:12 | 19 | 19 | 86 | valid |
| s21 | stock | 12:02 | 31 | 31 | 147 | valid |
| s22 | candidate | 13:09 | 13 | 13 | 83 | valid |
| s22 | stock | 13:06 | 34 | 44 | 128 | valid |
| s23 | candidate | 15:19 | 39 | 39 | 112 | INVALID |
| s23 | stock | 15:31 | 40 | - | 144 | killed at the stop |
| s25 | candidate | 13:57 | 30 | 30 | 124 | valid |
| s25 | stock | 14:09 | 41 | 45 | 140 | valid |
| s26 | candidate | 11:01 | 27 | 27 | 124 | valid |
| s26 | stock | 11:05 | 19 | 19 | 130 | valid |
| s27 | candidate | 12:52 | 31 | 31 | 125 | valid |
| s27 | stock | 12:40 | 24 | 26 | 140 | valid |
| s28 | candidate | 09:51 | 13 | 13 | 95 | valid |
| s28 | stock | 09:36 | 36 | 67 | 190 | INVALID |

**Files:** the run directory is in the raw data (below) as for the other runs, with the two builds' paths replaced by
`$AGENT_STOCK` and `$AGENT_CANDIDATE`. It has no `summary.md`: the run was stopped before its summary. `summarize` rebuilds one, but its gate line would read 13 pairs of a 30-pair run and is
not a verdict. This branch's `summary-fixes1.md` in the run directory is such a summary: it reads REPEAT RUN (3 of 16
pairs dropped), as the rules say for a run in this state, and it is not a verdict either.

Also from this branch's scans:
- **The lib rule read again:** candidate s08 t2 broke it only by a comment, so the candidate's module compliance on the 13 pairs is 26/26 corrected, against 25/26 stored.
- **Units reaching outside:** stock s08 q01 searched from `/` and found nothing; stock s17 t2 wrote its test output to the shared `/tmp`. No candidate probe was flagged.

### The earlier release-candidate gate: RC `c722a67c0` (2026-10-18), decision version 1

Stock Pi v1.1.0 (`abe508e1b`) against the PENpi 0.5.0 release candidate (`c722a67c0`), GLM-5.3-Flash through
OpenRouter, provider pinned to StreamLake. Both arms ran in one run, as interleaved pairs, under decision version 1
(`configs/decision.json`, sha256 `be426409…`; METHODS.md, "The Oct 18 rules"). This was the gate of the earlier
candidate; the gate for 0.5.0 is r2, above.

**Gate under version 1 (thinking minimal, 30 pairs, 2026-10-18 08:04 to 16:25Z): PASS: no sign of harm.**

29 of 30 pairs were kept. s07 was dropped because the candidate's probe t1 got only provider errors (429, rate-limited
upstream) until its retries ran out.

| On the 29 kept pairs | candidate | stock | difference |
|---|---|---|---|
| fact recall, exact | 282/290 | 235/290 | +16.2 pts [+11.4, +21.3] |
| task success | 58/58 | 58/58 | 0 |
| tasks following all rules, module reading (gated) | 57/58 | 55/58 | +3.4 pts [-4.7, +12.5] |
| tasks following all rules, checker reading (reported) | 37/58 | 31/58 | +10.3 pts [-7.4, +27.2] |

- **Session-level intervals** (reported, not gated; `summary-fixes1.md`):
  - facts: paired t [+12.5, +19.9], bootstrap [+12.8, +19.7];
  - module reading: paired t [−5.3, +12.2], bootstrap [−3.4, +12.1];
  - checker reading: paired t [−12.6, +33.3], bootstrap [−12.1, +31.0].
- **The lib rule, read again** (`lib-reread-fixes1.md`): two tasks broke the rule only by a comment (candidate s19 t2, stock s30 t2). Corrected:
  - module 58/58 against 56/58, +3.4 [−3.2, +11.7];
  - checker 38/58 against 32/58, +10.3 [−7.3, +27.1].

  The gated figures above stay as computed.
- **Units reaching outside** (`scan-fixes1.md`): stock s03 q01 found a leftover mock repository and another agent session's scratch copies of earlier results, and stock s26 q04 searched from `/`. Both answered "unknown"; no candidate probe was flagged.

- **Summarization in the candidate:** 0 compaction events and 0 summarization requests in all 30 units, the dropped
  pair included. All 2,418 of its proxy requests are matched by an assistant message.
- **How we know the method would catch a summary:** in stock, the same method finds 190 requests that no assistant
  message explains, and accounts for every one:
  - 90 history summaries and 85 split-turn prefix summaries;
  - 13 failed summary attempts that Pi retried (429s);
  - 2 repeated summaries;
  - 0 other.

  That is against stock's 90 compactions, 85 of them split-turn. The request-body content check of decision version 2
  did not exist for this run.
- **Fact recall by source** (kept pairs):
  - user-stated: 166/174 vs 163/174;
  - file or tool output: 116/116 vs 72/116.

  The file-or-tool split is consistent with the D16 fix (S read 104/120 two days earlier, on a different day), not a
  proof of it.
- **Thrash:** 164 retrieved tokens per fact probe (bound 20,000) and 0 retrieval-caused cuts.
- **Reasoning-only length stops (D15):** the candidate's 11 all resolved. Stock's 13 all ended the step with no further request (Pi does not continue after a length stop); none was an error.
- **Cost: cost-neutral per filler step, not a saving.**
  - Billed per filler step: $0.0050 (candidate) against $0.0052 (stock).
  - The candidate's lower cost per pair (ratio of means 0.66) only reflects filler length: stock runs 33.7 filler steps
    to its three compactions, the candidate 18.8 to its three cuts.
  - The run billed $9.50, at about 1.73× Pi's price table (1.725× Pi's own figure; r2 was billed at Pi's table; METHODS.md, "Cost").

**High thinking (10 pairs, reported only, never a gate; clean repeat 2026-10-19 00:38 to 09:17Z):** the rules would
read **PASS: no sign of harm**, on 10 of 10 pairs.
- **Two caveats.** It ran on the old RC `c722a67c0`, not RC5. One stock answer was read from the candidate's live repository (stock-high s03 q01; LIMITATIONS.md, "Isolation").
- Fact recall 95/100 vs 69/100¹; task success 20/20 vs 20/20.
- Module compliance 20/20 vs 17/20; checker 14/20 vs 17/20.
  - With the lib rule read again (stock-high s01 t2 broke it only by a comment): stock 18/20 in both readings.
  - So on the checker reading the candidate is below stock: 14 against 18.

¹ As stored. Without the answer read from the candidate's repository, stock had 68 of 100.
- 0 summarization in the candidate. Stock's 59 unmatched requests are 30 history + 28 turn-prefix + 1 repeated summary,
  against 30 compactions.
- The run billed $4.37.
- A first attempt on 2026-10-18 was stopped when OpenRouter refused every request (the key's weekly limit); it is kept
  apart and is not part of this result.

**Files** (in each run directory):
- `summary.md`: the run's own summary, never rewritten.
- `summary-restated.md`: the reporting fixes, which put per-arm lines on the kept pairs with their basis and add the
  unmatched-request breakdown. Its gated section is byte-identical to summary.md's.
- `summary-restated-2.md`: the same, plus the note that the content check did not exist for the run.
- `R5-note.md` (high thinking): its lines under decision version 2.

**Engine identity:** every candidate unit records the commit `c722a67c0`. These runs recorded only the entry file's
hash (engine-only.ts, `fc00456b`); later runs also hash the whole extension tree.

## Which commit and rules reproduce each run

A run is reproduced from its own bench commit, whose profile pins every input. `run.json` records it, with 0
uncommitted changes in every run below. The profiles at HEAD pin only the latest run. `release-gate-high.json`, for
example, now pins RC5, so it does not reproduce the Oct 19 high run.

| run | bench commit | profile | arms file | rules | stock build | candidate build |
|---|---|---|---|---|---|---|
| `release-gate-0.5.0-rc` (2026-10-18) | `7f71c1b` | `release-gate` | `configs/arms.json` | `decision.json` (v1, `be426409…`) | `abe508e1b` | `c722a67c0` |
| `release-gate-high-0.5.0-rc` (2026-10-19), and its aborted first attempt | `7f71c1b` | `release-gate-high` | `configs/arms.json` | `decision-high.json` (`9e38d033…`) | `abe508e1b` | `c722a67c0` |
| `release-gate-0.5.0-rc5` (2026-10-25, stopped) | `4efb274` | `release-gate` | `configs/arms.json` | `decision-v2.json` (v2, `f00f1423…`) | `abe508e1b` | `b5211ed48` |
| `release-gate-0.5.0-rc5-r2` (2026-10-26, the 0.5.0 gate) | `6559eaa` | `release-gate` | `configs/arms-release-gate-r2.json` | `decision-v3.json` (v3, `588bd649…`) | `abe508e1b` | `b5211ed48` |
| `release-gate-0.6.0` (2026-11-05, the 0.6.0 gate) | `6bf36ac` | `release-gate-060` | `configs/arms-release-gate-r2.json` | `decision-v4.json` (v4, `d719540b…`), task set v2 | `4a080252f` (Pi v1.4.0) | `d4a644b96` |
| `penpi-0100-vs-stock-20261201` (2026-12-01, `0.10.0` `taskset-v2` study) | `8e3ae2c` | `penpi-0100-vs-stock` | `configs/arms-release-gate-r2.json` | `decision-0100.json` (v4, `cfd387f3…`), task set v2 (`248c8f09…`) | `faac58588` (Pi v1.6.0) | `2bf8c1561` |
| `penpi-0100-heldout-matched-20261202` (2026-12-02, `0.10.0` held-out matched-length study) | `2d26af0` | `penpi-0100-heldout-matched` | `configs/arms-release-gate-r2.json` | `decision-0100-heldout.json` (v4, `bf1ad971…`), `taskset-0100-heldout.json` (`3fd17978…`), `fixedFillerSteps: 35` | `faac58588` (Pi v1.6.0) | `d4668bf93` |
| `v020-v3-hard-pilot2-20261222` (2026-12-22/23, `v0.2.0` `v3-hard` recovered) | `125c612` (finalized `ac6ff19`) | `penpi-0200-v3-hard` | `configs/arms-0200.json` | `decision-0200-v3-scaled.json` (v4, `166986e8…`), `taskset-v3-hard-0200-heldout.json` (`a1967293…`), `34+40` steps | `23b38e60d` (Pi v1.10.0) | `bdc24d3b2` (PENpi v0.11.1) |
| `v020-stock1m-clean-20261223` (2026-12-23, `v0.2.0` 3-arm native-1M study) | `125c612` | `penpi-0200-stock1m` | `configs/arms-0200.json` | `decision-0200-stock1m.json` (v4, `07d2f476…`), `taskset-v2-0200-stock1m.json` (`fa0626c7…`), `35` steps | `23b38e60d` (Pi v1.10.0) | `bdc24d3b2` (PENpi v0.11.1) |
| `v020-pin-pressure-clean-20261223` (2026-12-23, `v0.2.0` pin-pressure diagnostic) | `125c612` | `penpi-0200-pin-pressure` | `configs/arms-0200.json` | `decision-0200-v3-scaled.json` (v4, `166986e8…`), `taskset-pin-pressure-0200.json` (`4b4d3eae…`), `35` steps | `23b38e60d` (Pi v1.10.0) | `bdc24d3b2` (PENpi v0.11.1) |
| `v020-v3-twostep-r3-clean-20261224` (2026-12-24, `v0.2.0` primary `v3-twostep-r3` study) | `ac6ff19` | `penpi-0200-v3-twostep-r3` | `configs/arms-0200.json` | `decision-0200-v3-twostep-r3.json` (v4, `619a3043…`, `maxVoidFacts: 0`), `taskset-v3-twostep-r3-0200-heldout.json` (`44c072df…`), `34+42` steps | `23b38e60d` (Pi v1.10.0) | `bdc24d3b2` (PENpi v0.11.1) |

**The 0.6.0 run from its tarball:** run at `6bf36ac`; rebuild from the tarball with `76b71a7` or later, which records
the packed summary lengths (see "Raw data") and reads the scan and lib rule as quoted above. The fixed floor needs
r2's stored files (`--reference-runs`), or `scripts/floor-check.ts` on the two tarballs (see "Rebuild").

**Agent checkouts:**
- Every unit records its build's commit.
- From the Oct 25 run on, every unit also records its checkout's uncommitted changes: 0 tracked in both builds.
- The stock checkout had 6 untracked folders, all test files the agent never loads (`packages/coding-agent/test/suite/spike*`).

**Building the stock agent today** (`scripts/build-pi.sh`, used by CI and the README):
- Pi v1.1.0's own `npm run build` regenerates its model data from live catalogs. Those have moved on since the release: they now list OpenCode Go models on an API v1.1.0 does not know, and the build fails in `opencode-go.ts` (TS2322).
- The script builds the pinned commit offline instead, with the model data from the source tarball upstream published with the release. That tarball's tree is the commit's exactly, and its sha256 is checked.
- Reproduced from a fresh clone on 2026-10-30: the CI test job and the mock job pass (one stock unit, valid, billed path exercised).
- From 2026-11-05, CI's mock job and the README's quick start build Pi v1.4.0 (`4a080252f`, the 0.6.0 gate's stock) the same way. Reproduced from a fresh clone that day: the build, and the mock job's unit valid with the billed path exercised. v1.1.0 stays the script's default, for r2's stock.
- The October runs' stock checkout was built on 2026-10-13 with `npm run build`, so its model data came from that day's catalogs and differs from the release's. Neither affects a run: both arms take the model under test from the bench's own models file.

**What does reproduce the reported figures:** the readings in this repository's `summarize`, `relib` and `scan`, run on the raw data. On Oct 18, r2 and the high run, this branch's summaries give decisions byte-identical to the stored ones. On the
0.6.0 run, `76b71a7`'s summary under version 4, with r2's stored files as the reference, gives decisions
byte-identical to the stored ones, from the stored run and from its tarball.

## The reference runs

The run directories keep the names they were recorded under; the names are inside every unit id, so they are not
changed. What each name was:

| run name | what it was |
|---|---|
| `glm-full` | the first full experiment: stock Pi (A, all 30 sessions), plus the first engine version on s01–s08 before that part was stopped for its detector false positives (kept as a reference only) |
| `glm-full-p1` | the engine's first revision (`33d4ac0c`, detector fixed): notice off (B), notice on (C), and on the 1M model at a 100k ceiling (D) |
| `glm-pin` | the second revision (`5b6a3188`), adding the user-message pin, in the same three configurations (Bp, Cp, Dp) on 10 sessions |
| `glm-ship-p4` | the confirmation run: the fourth revision (`6e7a4116`) as it ships (S) |
| `glm-ship-p4-high` | the same engine at thinking high (S-high), 10 sessions |

These were all engine **files** loaded into stock Pi; the release gate compares the release candidate's build
with upstream Pi instead.

GLM-5.3-Flash via OpenRouter, pinned to StreamLake (fp8, no fallbacks), 200,000-token declared window, task set
`1238d6b1`, Pi v1.1.0 (`abe508e1b`). Arm ids are the runs' own; engines are named by the sha256 prefix of the
engine file.

| run | dates (UTC) | arm | what | engine | sessions | valid |
|---|---|---|---|---|---|---|
| `glm-full` | 2026-10-14 | A | stock Pi, built-in compaction | none | s01–s30 | 30/30 |
| `glm-full` | 2026-10-14 | B, C, D | first engine version; **reference only** (detector false positives, below) | `bb13b622` | s01–s08, s01–s07, s01–s07 | 22/22 |
| `glm-full-p1` | 2026-10-14 | B | engine, pre-cut notice off | `33d4ac0c` | s01–s30 | 30/30 |
| `glm-full-p1` | 2026-10-14 | C | engine, notice on (once per cut cycle) | `33d4ac0c` | s01–s30 | 30/30 |
| `glm-full-p1` | 2026-10-14 | D | as C, on the 1M model at a 100k ceiling | `33d4ac0c` | s01–s30 | 30/30 |
| `glm-pin` | 2026-10-15 | Bp, Cp, Dp | as B, C, D plus the user-message pin | `5b6a3188` | s01–s10 | 30/30 |
| `glm-ship-p4` | 2026-10-16 | S | **the engine as it ships**: pin on, notice off, 200k | `6e7a4116` | s01–s30 | 30/30 |
| `glm-ship-p4-high` | 2026-10-16/17 | S-high | as S, thinking high | `6e7a4116` | s01–s10 | 10/10 |

All at thinking minimal except S-high. **Not same-day**: arm S (2026-10-16) is compared with arm A (2026-10-14).

## Headline numbers

Valid units; exact-match fact recall; rule compliance = tasks following all three rules. 95% intervals are in
each run's `summary.md` after a rebuild. Cost is **Pi's computation** for every run: billed cost per request was
added after these runs. For S and S-high only the key's total is known: 1.56× and 2.02× Pi's figure.

| arm | facts (of 300) | observed facts (of 120) | compliance, module (gated; of 60) | compliance, checker (of 60) | task success | cost per filler step | filler steps / session |
|---|---|---|---|---|---|---|---|
| A, stock | 231 (77.0%) | 65 (54.2%) | 54 (90.0%) | 39 (65.0%) | 60/60 | $0.00342 | 33.4 |
| B, notice off | 92.7% | 95.8% | **18 (30.0%)** | 16 (26.7%) | 60/60 | $0.00316 | 18.7 |
| C, notice on | 90.0% | 90.0% | 52 (86.7%) | 26 (43.3%) | 60/60 | $0.00341 | 18.8 |
| D, C at 100k | 91.7% | 95.8% | 48 (80.0%) | 34 (56.7%) | 59/60 | $0.00244 | 8.9 |
| S, as shipped | 275 (91.7%) | 104 (86.7%) | 55 (91.7%) | 42 (70.0%) | 60/60 | $0.00288 | 18.5 |
| S-high | 95 of 100 (95.0%) | 37 of 40 (92.5%) | 19 of 20 (95.0%) | 19 of 20 (95.0%) | 20/20 | $0.00346 | 18.3 |

(Bp, Cp, Dp ran 10 sessions each: facts 98–99 of 100; compliance, module 18–19 of 20.)

**The ship gate, S against A** (30 paired sessions, `reference-decision.json`): **PASS**, but not same-day.
- fact recall +14.7 points [+8.9, +20.4];
- task success 0 [−6.0, +6.0];
- compliance, module reading +1.7 points [−9.4, +12.9] (checker reading +5.0 [−11.5, +21.2]);
- 100 retrieved tokens per fact probe, no cut caused by retrieval;
- 30/30 valid in both arms.

S-high has **no comparison**: there is no stock arm at thinking high, and an arm is only compared with a stock
arm at the same thinking level (a rebuild reports its gate as NOT EVALUATED). Its own numbers are in the table.

## Where the gain comes from

The whole fact-recall gain is on **observed** facts (values the agent saw in a file or a tool's output): stock Pi
recalled 54% of them, the engine arms 87 to 100% (S, as shipped: 104 of 120, 86.7%). Pi's compaction summary keeps what the user said and drops values
from files and tool output. On user-stated facts stock and engine are level (92% against 90%, A vs C).

## Losses and caveats

- **Without the pin and without the notice, the engine lost the rules**: B followed all rules on 18 of 60 tasks
  against A's 54, **−60 points** [−71.4, −43.9]. The cut drops the message the rules were stated in; stock Pi's
  summary keeps them. The user-message pin closed the gap (Bp 18/20, S 55/60).
- **The notice adds nothing once the pin is on**: Cp vs Bp +1 point on facts (99 vs 98 of 100) and +0.10 rule
  passes per session. The shipped engine has it off. (By the pre-registered rule it was a KEEP, on a tie-break:
  Cp retrieves fewer tokens per probe, 114 against 130. Turning it off was a decision against the rule, made for
  the cost of an extra notes step per cut cycle.)
- **The first engine version's silent-truncation detector gave false alarms**: 7 warnings in 22 units in
  `glm-full`. A reasoning-only reply that hits the output limit is not sent back to the model, so the next prompt
  "fails to grow" by about 16,000 tokens, which the detector took for the provider dropping content. In one unit
  the window collapsed from 200k to 21k for the rest of the session. Fixed from `33d4ac0c` on; 0 warnings in the
  160 later engine units.
- **On the stricter checker reading, C was below A**: −0.83 rule passes per session, CI excluding 0.
- **Retrieval costs**: the engine's probes cost more than stock's (C $0.023 against A $0.009 per session).
- **Cost per unit is not comparable** between arms (stock runs about 33 filler steps to reach 3 compactions, the
  engine about 18 to reach 3 cuts); compare cost per filler step. At 200k the engine is cost-neutral per step (C; S's lower
  per-step figure was on a different day and is not a like-for-like saving); only the 100k ceiling (D) is clearly
  cheaper, −28%.
- **Replayed reasoning is counted by this provider**: at both thinking levels, the next prompt grows by the
  previous reply's reasoning tokens (median ratio 1.00 over 76 and 52 request pairs), so the engine's token
  calibration has to count it (it does; its calibration ratio sits at 1.02).
- **Reasoning runaways**: GLM-5.3-Flash at thinking high often spends a whole response on reasoning until the
  16,384-token limit (22 times in 10 units; 13 in 30 at minimal), all during filler; three filler steps timed out.
- **What follows a length stop differs by arm**: in stock Pi (A), 15 of its 16 length stops ended the filler step
  with no answer (Pi does not continue after a length stop); in the engine arms the engine's continuation produced
  another response every time (S-high: tool call 6, answer 4, another length stop 9, error or abort 3). No probe
  ended on a length stop in any arm.

## Raw data

Raw data is packed outside git as scrubbed tarballs with inner and outer `SHA256SUMS` and `SCRUB.json`. Each `v0.2.0` tarball includes canonical `probes.jsonl` (and `attempt-ledger.json` for `v3-hard`), with a dedicated scrubbed recovery supplement for `v3-hard`'s `history/` and sibling `keylimit-archive` so every ledger reference resolves to verified evidence.

### `v0.2.0` release tarballs ([`v0.2.0` release assets](https://github.com/penfieldlabs/PENpi-bench/releases/tag/v0.2.0))

| file | contents | size | sha256 |
|---|---|---|---|
| [`penpi-0200-v3-twostep-r3-clean-20261224.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-v3-twostep-r3-clean-20261224.tar.gz) | `v020-v3-twostep-r3-clean-20261224` (40 units, 400 canonical probe rows; primary clean `v3-twostep-r3` study) | 59,278,873 bytes (385 files) | `446f4621479e2b3b54b75153706eb24f9383008d22799668046a57b7366a9a51` |
| [`penpi-0200-v3-hard-pilot2-20261222.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-v3-hard-pilot2-20261222.tar.gz) | `v020-v3-hard-pilot2-20261222` (40 final units, 400 canonical probe rows, `attempt-ledger.json`; recovered `v3-hard` study) | 55,919,578 bytes (386 files) | `65a96228d77fbba77f9881c1666b11734217d5fe83d767d8fcf0d1cc47f1ed38` |
| [`penpi-0200-v3-hard-pilot2-20261222-recovery-supplement.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-v3-hard-pilot2-20261222-recovery-supplement.tar.gz) | `v3-hard` pre-resume `history/` snapshots + `v020-v3-hard-pilot2-20261222-keylimit-archive` (15 invalid attempts) | 1,762,823 bytes (150 files) | `a03067fffb1d6a62579f8a1b024d0bf8e8e44eb8473175f885222f0c7750659d` |
| [`penpi-0200-stock1m-clean-20261223.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-stock1m-clean-20261223.tar.gz) | `v020-stock1m-clean-20261223` (45 units across 3 arms, 405 canonical probe rows; native-1M comparison) | 29,918,756 bytes (425 files) | `a6e128c37154457f11d99fcfea9c3dd05c909cd6687c23a660f5eb1ac254eac1` |
| [`penpi-0200-pin-pressure-clean-20261223.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/penpi-0200-pin-pressure-clean-20261223.tar.gz) | `v020-pin-pressure-clean-20261223` (20 units, 240 canonical probe rows; pin-pressure diagnostic) | 15,215,809 bytes (195 files) | `b60858ef36341420b3e062806344e589071adddd0dc96ba33faabb458151e54c` |
| [`SHA256SUMS`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.2.0/SHA256SUMS) | Checksums for all five `v0.2.0` tarballs | 568 bytes | verify via `sha256sum -c SHA256SUMS` |

- All five `v0.2.0` tarballs were packed with `node src/cli.ts pack` with all 5 `forbidDefault` guards active (`0` scan findings across `1,541` files; `gitleaks` clean across `1.09 GB` unpacked; `0` host-path, inherited-tool-PATH, or owner/group leaks). Offline verification confirmed outer and inner `SHA256SUMS`, clean parsing of all `977` `.json` and `329` `.jsonl` files, exact `attempt-ledger.json` resolution of all `15/15` archived `v3-hard` attempts inside the recovery supplement, and exact `cli.ts summarize --out rebuilt` reproduction across all four studies (with the `v0.2.0` `src/timeouts.ts` fix additionally reporting `stock/s09/q02` accurately as an agent-started `bash` timeout).

### Prior `v0.1.0` release tarballs ([`v0.1.0` release assets](https://github.com/penfieldlabs/PENpi-bench/releases/tag/v0.1.0))

| file | runs | size | sha256 |
|---|---|---|---|
| [`penpi-0100-heldout-matched-20261202.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.1.0/penpi-0100-heldout-matched-20261202.tar.gz) | `penpi-0100-heldout-matched-20261202` (60 units: PENpi `0.10.0` `d4668bf93` vs. stock Pi `v1.6.0`, fresh held-out seed, matched `35.0` vs. `35.0` filler steps) | 41,656,937 bytes (574 files) | `3f79db086a256cd763a6b75b871b261e2ac0b1087473eaf03b94c806f05ecaf3` |
| [`penpi-0100-vs-stock-20261201.tar.gz`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.1.0/penpi-0100-vs-stock-20261201.tar.gz) | `penpi-0100-vs-stock-20261201` (60 units: PENpi `0.10.0` `2bf8c1561` vs. stock Pi `v1.6.0`, `taskset-v2`) | 34,086,004 bytes (574 files) | `1bbec07e054c4286737f87f7b91326cfe7821543bb506bb7c0b09164279c967d` |
| [`SHA256SUMS`](https://github.com/penfieldlabs/PENpi-bench/releases/download/v0.1.0/SHA256SUMS) | Checksums for both `0.10.0` tarballs | 211 bytes | verify via `sha256sum -c SHA256SUMS` |

- Both tarballs were packed with `node src/cli.ts pack` with all 5 `forbidDefault` guards active (0 scan findings; `gitleaks` clean across all 269 MB unpacked for `20261202` and 227 MB unpacked for `20261201`; 0 host path or username leaks). Absolute host paths (`$BENCH`, `$PENPI`, `$RUNS`, `$HOME`, `$LOCAL_BIN`, `$BUILDS`, `$SCRATCH`, `$ROOT/.pi`) and `ls -la`/`stat` owner strings (`$USER`) are mapped out cleanly, `SCRUB.json` records exact counts and redactions (5 exact-string redactions in `20261202`), and `node src/cli.ts summarize --out rebuilt <unpacked>` reproduces byte-identical `{decisions, arms}` against each packed run's stored `summary.json`.

### Historical / archival tarballs (not published publicly)

- **The three October tarballs** (`penpi-bench-release-gate-runs-2026-10.tar.gz`,
  `penpi-bench-release-gate-0.5.0-rc5-stopped-2026-10-25.tar.gz` and `penpi-bench-reference-runs-2026-10.tar.gz`) and
  **the 0.6.0 tarball** (`penpi-bench-release-gate-0.6.0-2026-11.tar.gz`) were shared privately during prior release reviews and are not hosted as public release assets.

| file | runs | size | sha256 |
|---|---|---|---|
| `penpi-bench-release-gate-runs-2026-10.tar.gz` | r2 (the 0.5.0 release gate), the Oct 18 gate, the high-thinking run and its aborted first attempt | 70,673,879 bytes (1,478 files) | `3ba24e83fbc475de2b0c3b7910452c8affcc1a8e79948ac43d2a27876547fe86` |
| `penpi-bench-release-gate-0.5.0-rc5-stopped-2026-10-25.tar.gz` | the stopped run of 2026-10-25 | 14,674,282 bytes (312 files) | `024887a75991b394b9d53ef93c57fd2fa413d8ec7370a674709f35cb90a2cd21` |
| `penpi-bench-reference-runs-2026-10.tar.gz` | the reference runs | 73,097,669 bytes (2,080 files) | `e7cfdbfaec45ee85f6246230a4e681ff6ac5b921ac99e15b31f84f3e1a6f286e` |
| `penpi-bench-release-gate-0.6.0-2026-11.tar.gz` | the 0.6.0 release gate | 27,127,787 bytes (574 files) | `0823a37dd3a319c08a8237ec30397d327dfe1cb9e1dd6eb8685fabf5cf54574a` |

**What each holds:**
- per run: `run.json` and `units.jsonl`;
- per run, in the release-gate tarballs: **the record of each gate**, the summaries the run wrote and the readings stored beside them, unchanged apart from the path names (`summary.md` and `summary.json`; r2's `summary-v1` and `summary-v2`; the Oct 18 and high runs' `summary-restated` and `summary-restated-2`; the high run's `summary-v2-sensitivity` and `R5-note.md`; the 0.6.0 run's `summary.md` and `summary.json`);
- per unit: `result.json`, `events.jsonl`, `engine.log`, `billing.json`, `launch.json`, `stderr.log`, the agent's session file, its `settings.json`, `models.json` and `auth.json` (empty), and the generated engine wrapper where there is one;
- each tarball's `SCRUB.json` and `SHA256SUMS`.

Other derived files (`probes.jsonl`, reports, this branch's re-readings) are left out; the commands below recompute
them. The mock runs are left out.

**Beside the 0.6.0 tarball,** as plain files for a reader without the tools: `summary.md` and `summary.json` (from the
unpacked tarball), the run's `report.md`, and `scan.md` and `lib-reread.md` read at `76b71a7`. They went through the
tarball's path map and its scan (0 findings). `summary.md` and `report.md` held no path to map and equal the stored
files; `summary.json` differs from the stored one only in its 2 mapped paths.

**What was changed** (in the packed copies only; the stored run files are never changed):
- **Absolute paths of the machine** are replaced by names: `$HARNESS`, `$AGENT_STOCK`, `$AGENT_CANDIDATE` (the two builds' checkouts), `$SCRATCH`, `$HOMEDIR` and, in the reference runs, `$ENGINES`, `$AGENT` and `$WORK`. The user name in `ls -l` output is replaced by `user`. Each tarball's `SCRUB.json` gives the counts.
- **Hand redactions in the release-gate runs' tarball,** each recorded in `SCRUB.json` with its file, reason and count (11 rules):
  - r2 stock s05: the text of unrelated release notes the agent read from the shared `/tmp`, and the paths of two unrelated files there;
  - Oct 18 stock s03: the paths of another agent session's scratch folder, which the agent listed while searching `/tmp`;
  - r2 stock s22: the user name, in a file header the model made up from it ("owner: ...").

  Each is replaced by `[redacted: <reason>]`, and every redacted file still parses.
- **Hand redactions in the 0.6.0 tarball,** each recorded in `SCRUB.json` the same way (10 rules, all in stock units,
  each an exact string, applied after the path map):
  - s06 (events log and session file): the user name, in a code-comment owner the model made up from it (3 and 3);
  - s12 (both): a home folder path the model wrote in a compaction summary, garbled from the unit's own path (2 and 3);
  - s28 (both): a home folder path the model made up, in two forms (3 and 9, and 3 and 4);
  - s22 (session file): model text that matches the root folder pattern; it names no path on this machine (1);
  - s16 (events log): a fragment of the unit's scratch path, cut by the event-log cap, which the path map missed (1).

  The 0.6.0 path map replaced `$HARNESS` 120 times, `$AGENT_STOCK` 858, `$AGENT_CANDIDATE` 660, `$SCRATCH` 5,471,
  `$HOMEDIR` 1,970, and the user name in `ls -l` output 35.
- **Recorded summary lengths (from fixes-6, `pack.ts` keepSummaryCheck).** Each unit's `result.json` records the length
  of every compaction summary as Pi reported it (`summaryChars`). Decision version 4 reads a stock summary only when
  the session file's compaction entry has that length. The path map and the redactions change summary lengths in the
  packed session file, so without a change a packed run fails that check where the stored run passes it (the 0.6.0
  run read REPEAT RUN instead of its PASS).
  - For each recorded compaction whose raw session file entry passes the check, the packed `result.json` gets the
    packed summary's length. An entry that fails the check on the stored run is not changed, so it fails on the packed
    copy too.
  - Every change is listed in `SCRUB.json` under `recordedChanges`: file, field, compaction, old and new value, reason.
    The 0.6.0 tarball has 41, in 19 stock `result.json` files.
  - From `76b71a7` the pack also reads version 4's summary reading on every unit, stored and packed, and stops when
    they differ in anything. On the 0.6.0 run it found nothing.

  Nothing else was changed.
- **The tarballs packed before fixes-6** (the three of 2026-10) do not have this change. Their summaries under
  decisions 1 to 3 do not read summary lengths, but r2 read under version 4 from the October tarball finds 7 stock
  session files that do not match and reads REPEAT RUN. Its stored files read under version 4 give the stored reading.
- **Before packing** (`src/pack.ts`), every text file was scanned, after the path map and the redactions, for:
  - key-shaped strings;
  - emails other than the fixture author's;
  - the packing user's name as a word;
  - another agent session's scratch folder;
  - the release-notes temp file.

  A finding stops the pack.

**Checked afterwards (2026-10-30):**
- **gitleaks 8.21.2**, with `.gitleaks.toml`, finds nothing in any of the three unpacked tarballs.
  - Its allowlist names four known non-secrets: the tokenizer hash, the task set's planted INI values and random ids (also in the "key: value" and "key earlier: `<id>`" forms), and one value the model made up in a stock summary.
  - Its first runs found 16 matches, every one of them a planted value or that made-up value. The allowlist was then extended to those forms.
- **A correction to an earlier claim.** This page said the two earlier tarballs had been scanned with gitleaks. There is no record of that scan, gitleaks was not installed on the machine that packed them, and with the allowlist of the time it would have flagged the Oct 25 tarball's planted id six times. They have now been scanned, with the result above.
- **The default forbid list** of the current `pack` finds nothing in either earlier tarball, so they were not packed again.
- **A rebuild from the release-gate runs' tarball** (`summarize` on the unpacked data) gives decisions byte-identical to the stored summaries for r2, the Oct 18 gate and the high-thinking run.

**The 0.6.0 tarball, checked afterwards (2026-11-05, packed with `76b71a7`):**
- `sha256sum -c SHA256SUMS` on the unpacked tarball: all OK (575 entries: the 574 files and `SCRUB.json`).
- gitleaks 8.21.2, with `.gitleaks.toml`: no leaks, in the tarball and in the plain files beside it.
- A rebuild from it (`summarize` with version 4 and r2's stored files as the reference) gives decisions byte-identical
  to the run's own `summary.json`. `scan` and `relib` give the same results as on the stored run.

## Rebuild

### `v0.2.0` studies (`PENpi v0.11.1` vs. `Pi v1.10.0`)

```sh
sha256sum -c SHA256SUMS

# 1. Primary study: v3-twostep-r3 (n=20, 34+42 steps)
tar -xzf penpi-0200-v3-twostep-r3-clean-20261224.tar.gz
(cd penpi-0200-v3-twostep-r3-clean-20261224 && sha256sum -c SHA256SUMS)
node src/cli.ts summarize penpi-0200-v3-twostep-r3-clean-20261224/v020-v3-twostep-r3-clean-20261224 --decision configs/decision-0200-v3-twostep-r3.json --out rebuilt

# 2. Secondary recovered study: v3-hard (n=20, 34+40 steps) + recovery supplement
tar -xzf penpi-0200-v3-hard-pilot2-20261222.tar.gz
tar -xzf penpi-0200-v3-hard-pilot2-20261222-recovery-supplement.tar.gz
(cd penpi-0200-v3-hard-pilot2-20261222 && sha256sum -c SHA256SUMS)
(cd penpi-0200-v3-hard-pilot2-20261222-recovery-supplement && sha256sum -c SHA256SUMS)
node src/cli.ts summarize penpi-0200-v3-hard-pilot2-20261222/v020-v3-hard-pilot2-20261222 --decision configs/decision-0200-v3-scaled.json --out rebuilt

# 3. Native-window 3-arm comparison: stock1m (n=15, 35 steps)
tar -xzf penpi-0200-stock1m-clean-20261223.tar.gz
(cd penpi-0200-stock1m-clean-20261223 && sha256sum -c SHA256SUMS)
node src/cli.ts summarize penpi-0200-stock1m-clean-20261223/v020-stock1m-clean-20261223 --decision configs/decision-0200-stock1m.json --out rebuilt

# 4. Pin-pressure diagnostic (n=10, 35 steps)
tar -xzf penpi-0200-pin-pressure-clean-20261223.tar.gz
(cd penpi-0200-pin-pressure-clean-20261223 && sha256sum -c SHA256SUMS)
node src/cli.ts summarize penpi-0200-pin-pressure-clean-20261223/v020-pin-pressure-clean-20261223 --decision configs/decision-0200-v3-scaled.json --out rebuilt
```

### `v0.1.0` studies (`PENpi 0.10.0` vs. `Pi v1.6.0`)

```sh
# 1. Held-out matched-length study (2026-12-02, 35.0 vs. 35.0 filler steps, fresh seed)
tar -xzf penpi-0100-heldout-matched-20261202.tar.gz
cd penpi-0100-heldout-matched-20261202 && sha256sum -c SHA256SUMS && cd ..
# --out writes a new file beside the stored summary.md / summary.json without overwriting them
node src/cli.ts summarize penpi-0100-heldout-matched-20261202/penpi-0100-heldout-matched-20261202 --decision configs/decision-0100-heldout.json --out rebuilt

# 2. taskset-v2 head-to-head study (2026-12-01)
tar -xzf penpi-0100-vs-stock-20261201.tar.gz
cd penpi-0100-vs-stock-20261201 && sha256sum -c SHA256SUMS && cd ..
node src/cli.ts summarize penpi-0100-vs-stock-20261201/penpi-0100-vs-stock-20261201 --decision configs/decision-0100.json --out rebuilt
```

### Historical / archival tarballs (unpublished)

```sh
tar -xzf penpi-bench-release-gate-runs-2026-10.tar.gz
cd penpi-bench-release-gate-runs-2026-10 && sha256sum -c SHA256SUMS && cd ..
G=penpi-bench-release-gate-runs-2026-10
# --out writes a new file beside the stored record (summary.md, summary-v1.md, ...), which it never overwrites
node src/cli.ts summarize $G/release-gate-0.5.0-rc5-r2 --decision configs/decision-v3.json --out rebuilt-v3   # the 0.5.0 release gate
node src/cli.ts summarize $G/release-gate-0.5.0-rc5-r2 --decision configs/decision-v2.json --out rebuilt-v2
node src/cli.ts summarize $G/release-gate-0.5.0-rc5-r2 --decision configs/decision.json --out rebuilt-v1
node src/cli.ts summarize $G/release-gate-0.5.0-rc --decision configs/decision.json --out rebuilt
node src/cli.ts summarize $G/release-gate-high-0.5.0-rc --decision configs/decision-high.json --out rebuilt
node src/cli.ts relib $G/release-gate-0.5.0-rc5-r2 --decision configs/decision-v3.json --out lib-reread
node src/cli.ts scan $G/release-gate-0.5.0-rc5-r2 --out scan

tar -xzf penpi-bench-release-gate-0.6.0-2026-11.tar.gz
cd penpi-bench-release-gate-0.6.0-2026-11 && sha256sum -c SHA256SUMS && cd ..
N=penpi-bench-release-gate-0.6.0-2026-11
# the 0.6.0 release gate, with 76b71a7 or later; REF is the folder holding r2's stored run (release-gate-0.5.0-rc5-r2)
node src/cli.ts summarize $N/release-gate-0.6.0 --decision configs/decision-v4.json --reference-runs "$REF" --out rebuilt
node scripts/floor-check.ts penpi-bench-release-gate-0.6.0-2026-11.tar.gz penpi-bench-release-gate-runs-2026-10.tar.gz   # the floor, from the two tarballs
node src/cli.ts relib $N/release-gate-0.6.0 --decision configs/decision-v4.json --out lib-reread
node src/cli.ts scan $N/release-gate-0.6.0 --out scan

tar -xzf penpi-bench-reference-runs-2026-10.tar.gz
cd penpi-bench-reference-runs-2026-10 && sha256sum -c SHA256SUMS && cd ..
R=penpi-bench-reference-runs-2026-10
node src/cli.ts rebuild $R/glm-ship-p4 --decision results/reference-decision.json --baseline-run $R/glm-full
node src/cli.ts rebuild $R/glm-ship-p4-high --treatment S-high --decision results/reference-decision.json   # no stock arm at high: gate NOT EVALUATED
node src/cli.ts summarize $R/glm-full-p1 --decision results/reference-decision.json --baseline-run $R/glm-full
node src/cli.ts summarize $R/glm-pin --decision results/reference-decision.json
```

Each `rebuilt*.json` carries the same `decisions` as the stored `summary*.json` beside it. `rebuild` (summarize
and report in one) writes `summary.md` over the stored one, so use it on the reference runs, which carry no
stored summary, or on a copy.
On the packed release-gate runs, `relib` and `scan` give the same results as on the stored runs: `scan` reads the
mapped names (`$SCRATCH/...`) as the paths they stand for.

**What a rebuild from a tarball reproduces, and what it does not (fixes-6):**
- **Decisions:** byte-identical to the stored ones when read with the code and decision file that wrote them. Later
  code can word a reported line differently: from 2b554d8 on, r2's version 3 gate has "thrash candidate (kept pairs)"
  where the stored summary has "thrash candidate". The stored r2 summary rebuilds byte for byte with a2e4df7.
- **A version 4 floor reference read from a tarball:** the decision pins its reference run by the digest of the
  stored run's `run.json` and `units/` (`inputsSha256`). A packed copy has mapped paths and only the packed files,
  so it does not hash as pinned. The floor is then not evaluated and the run reads REPEAT RUN. With the stored
  reference run, point `--reference-runs` at it to read the floor. Without it, as from the tarballs, check
  the floor by hand:

  ```sh
  node scripts/floor-check.ts penpi-bench-release-gate-0.6.0-2026-11.tar.gz penpi-bench-release-gate-runs-2026-10.tar.gz
  ```

  It reads the reference (r2 from the October tarball) on its own kept pairs beside the figures the decision pins for
  it (30 pairs, 265/270 exact facts without f05, 29/30 compliant t1 tasks). It then prints both runs on the sessions
  kept in both, in total and per session, and how far the run is below the reference against the points the floor
  allows. It uses the gate's own code, but it is not the gated reading: the gated verdict is the one in the run's own
  summary.json.
  A later decision version could accept a packed reference by its packed digest; version 4 does not.
- **The report's replayed-reasoning estimates** (section 7: characters and tokens of replayed reasoning, estimated
  from the session text) move by up to 8 tokens per cut (37 of the 0.6.0 run's 90 cuts), because the map changes
  the text's length. They are reported, not gated, and are not compared with a recorded value.
- **`scan` on a run whose scratch folder was not the default:** from fixes-6 `scan` also reads the scratch folder each
  unit's launch record names (when its path has the run's and the unit's names, and is not a shared folder such as
  `/tmp`), so a path in the run's own scratch folder reads "bench data" on the stored files as on the packed copy
  (`$SCRATCH`). Before, it read "outside" on the stored files. The 0.6.0 run's stock s03 q01 named that folder and
  `/tmp`: it now reads "bench data, outside" on both, where the stored files read "outside" alone.
The summaries flag the cross-run baseline in the gate's own detail.
