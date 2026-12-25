# The baseline: what "stock" means, and every setting the harness changes

In the harness CLI and JSON schemas, the baseline arm ID is **`stock`** (and **`stock-1m`** for the native-1M arm). In public prose and tables, this arm is **`Pi v1.10.0`** (or **`Pi v1.10.0 (native 1M)`**) for the `v0.2.0` studies, and **`Pi v1.6.0`** / **`Pi v1.5.0`** / **`Pi v1.4.0`** for historical studies.

**`Pi v1.10.0` (`stock`)** is upstream Pi at the exact commit `PENpi v0.11.1` is based on (`23b38e60d3506a7fefc2b31db65e680f4d7a8350`), running with Pi's built-in compaction (an LLM summary of older messages when context nears the declared window) and no context engine, under the shared settings below.

The setting that shapes every 200k head-to-head comparison most is the **declared context window**:
- In all four `v0.2.0` studies, the `stock` (`Pi v1.10.0`) and `candidate` (`PENpi v0.11.1`) arms declare a **200,000-token window**, even though `deepseek/deepseek-v4.1-flash-1017` natively accepts **1,048,576 tokens**. Under the 200k ceiling, `Pi v1.10.0` compacts at `183,616` tokens (`200,000 - 16,384`) and `PENpi v0.11.1` performs FIFO context cuts against the same 200k ceiling. That 200k budget is an **imposed context-pressure condition**, not `Pi v1.10.0` at the model's native window.
- To measure what happens **without** that 200k cap, `v0.2.0` adds a third arm — **`Pi v1.10.0 (native 1M)` (`stock-1m`)** in `configs/arms-0200.json` and `configs/profiles/penpi-0200-stock1m.json` (`allowNoEviction: true`, declared window `1,048,576`). In that 15-session matched-length study, `Pi v1.10.0 (native 1M)` ran with **0 compactions** and achieved **`105/105` (100.0%) exact recall**, beating `PENpi v0.11.1` (`200k`) on exact recall (`102/105`, `97.1%`, with 3 formatting-only misses; normalized tie `105/105` vs. `105/105`) while costing ~57.0% more (`$2.39` vs. `$1.53`) and using ~183.3% more (`2.83×`) prompt tokens (`500.65M` vs. `176.74M` — equivalently, `PENpi v0.11.1` cost ~36.3% lower and used `64.7%` fewer prompt tokens under 91.3–97.5% cache-read reuse). Native-window Pi therefore represents an accurate, higher-cost full-context baseline on sessions that still fit inside 1M tokens.

The **`candidate`** arm (`PENpi v0.11.1`, commit `bdc24d3b2be5b9ce5848386b0cca1bdaa9a2b7cb`) runs PENpi's own build with its built-in context engine on shipping defaults; the harness changes nothing in it beyond the common settings below. It loads **only** the context engine through `.pi/extensions/penpi/engine-only.ts` (`--no-extensions`): its units offer the model seven tools (Pi's `read`, `bash`, `edit`, `write` plus the engine's `context_search`, `context_recall`, `context_notes`) and **no persistent memory layer**. Shipped PENpi additionally includes Penfield MCP memory and `search_transcript`, which these studies intentionally disable so cross-session state cannot leak across units. (In prototype mode, an `engine` arm loads an engine file into the Pi build with compaction off.)

Everything below applies to **every arm**, unless the table says otherwise. Each line is a deliberate change from interactive terminal `pi`, with the reason.

## `Pi v1.10.0` (the `v0.2.0` studies)

For all four `v0.2.0` studies (`penpi-0200-v3-twostep-r3`, `penpi-0200-v3-hard`, `penpi-0200-stock1m`, `penpi-0200-pin-pressure`), the baseline build is upstream **`Pi v1.10.0`** (`23b38e60d3506a7fefc2b31db65e680f4d7a8350`, build tree `c57f63aba1a9a670c1a404ecfcf73efbe6549f80403c68ed4975977f2b0367e7`, built by `scripts/build-pi.sh` with the release's own model data), and the candidate build is **`PENpi v0.11.1`** (`bdc24d3b2be5b9ce5848386b0cca1bdaa9a2b7cb`, build tree `3fcd7f7aacc1d7f0b45071a63ee6b4d8e2981a97f64bc144c5f006e936b54caf`):

- **Identical builds across all four studies:** Both complete build trees were verified unchanged before and after every study. Note that the candidate's underlying upstream `package.json` still reports Pi `1.10.0`; its PENpi release tag and commit (`bdc24d3b2be5`) establish its `v0.11.1` identity.
- **Settings defaults (`configs/arms-0200.json`):** compaction on (`reserveTokens: 16,384`, `keepRecentTokens: 20,000`) for `stock` and `stock-1m`; `cacheWarming: "off"` in all arms; `enableInstallTelemetry: false` in all arms; shared retry policy (`maxRetries: 8`, `baseDelayMs: 2,000`, `maxAgentDelayMs: 30,000`) in all arms; `compat.supportsDeveloperRole: false` in the models config so every arm sends `system`.

## Historical baselines: `Pi v1.6.0` (`v0.1.0`) and `Pi v1.5.0` (`0.7.0`)

- **`Pi v1.6.0` (`faac585884ae`, `v0.1.0` / PENpi `0.10.0` studies):** Compaction defaults (`16,384` / `20,000`), `cacheWarming: "idle"` forced `"off"` in both arms, `enableInstallTelemetry: true` forced `false` in both arms, `system` role for OpenRouter reasoning models.
- **`Pi v1.5.0` (`f9a263655`, `0.7.0` gate):** Moved from `Pi v1.4.0` (`4a080252f`); same compaction defaults (`16,384` / `20,000`), shorter system prompt (~580 chars less), schema-validated tool arguments, atomic session rollback, and deterministic active-tool ordering.

## Agent settings (`configs/arms-0200.json`, written to each unit's private `settings.json`)

| setting | Pi default | harness | arms | why |
|---|---|---|---|---|
| `compaction.enabled` | `true` | `true` | `stock`, `stock-1m` | Pi's default, set explicitly so the harness checks `get_state.autoCompactionEnabled`; a unit reporting otherwise is invalid. |
| `compaction.enabled` | `true` | `false` | `engine` (file, prototype) | Prototype engine-file arms replace compaction and refuse to run with compaction enabled. |
| `compaction.*` | build default | not set | `candidate` | The candidate build decides how its built-in engine relates to compaction; the harness verifies zero compaction events and zero summarization requests independently. |
| `compaction.reserveTokens`, `keepRecentTokens` | `16,384` and `20,000` | not set (defaults) | `stock`, `stock-1m` | `Pi v1.10.0` compacts at declared window minus `16,384` (`183,616` at 200k; `1,032,192` at native 1M, yielding 0 compactions in `stock1m`) and keeps the last ~20,000 tokens. |
| `cacheWarming` | `"idle"` (Pi v1.5.1+); `"off"` (PENpi 0.10.0+) | `"off"` | all | Idle background cache-warming spends credits outside session turns and depends on timing; disabled identically across all arms. |
| `enableInstallTelemetry` | `true` (Pi); `false` (PENpi 0.10.0+) | `false` | all | Units run offline (`--unshare-net`) and must emit no telemetry pings. |
| `quietStartup` | `false` | `true` | all | Suppresses startup banner; RPC mode does not expose it to the model. |
| `retry.maxRetries`, `retry.baseDelayMs`, `retry.maxAgentDelayMs` | `3`, `2,000`, `60,000` | `8`, `2,000`, `30,000` | all | Shared retry policy across all arms (including Pi compaction summary calls) so transient provider HTTP 429s do not abort units prematurely. On `v3-twostep-r3`, this recovered 16 HTTP 429s (8 per arm) identically. |
| engine entry & options | full PENpi extension (engine + Penfield MCP) | `-e .pi/extensions/penpi/engine-only.ts`, no custom options | `candidate` | Runs PENpi's shipping context engine alone without Penfield persistent memory so cross-session state cannot leak across units. |

## Command line and environment (`src/unit.ts`)

| | value | why |
|---|---|---|
| `--mode rpc` | | Harness drives the agent one prompt at a time over Pi's RPC protocol, logging every event. |
| `--provider`, `--model`, `--thinking` | from the model role | Model and thinking level under test (`ds-200k` at 200k; `ds-1m` at native 1M for `stock-1m`). |
| `--session-dir` | unit-private directory | Each unit runs a fresh session whose JSONL is preserved as raw evidence. |
| `--no-extensions` | | Disables auto-discovered/configured/built-in extensions (no MCP servers, no third-party plugins); `candidate` loads only `-e .pi/extensions/penpi/engine-only.ts` plus the harness tool guard. |
| `--no-skills`, `--no-prompt-templates`, `--no-themes`, `--no-context-files`, `--no-approve` | | Ensures zero host configuration, `AGENTS.md`, or repo-local trust leaks into any arm. |
| `HOME`, `PI_CODING_AGENT_DIR`, `TMPDIR` | unit-private directories | Isolated per unit; host-backed `/tmp`, `/var/tmp`, `/dev/shm`, and `$TMPDIR` are wiped at phase boundaries (`post-plant`, `post-replant`, `pre-probes`). |
| `PENPI_ENGINE_LOG` | `<unit dir>/engine.log` (`candidate` only) | Enables per-request engine telemetry and cut/detector logs; missing/empty log or zero cut entries invalidates a `candidate` unit. |
| `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0` | | Prevents non-model network traffic. |
| prompt timeout | `900 s` per prompt | Aborts stalled prompts; decision v4 classifies probe timeouts by cause (model-side vs. infrastructure). |

## The model (`configs/models.openrouter-deepseek-pearl-research-fp4.json`)

| | value | why |
|---|---|---|
| model | **`v0.2.0` & `v0.1.0`:** `deepseek/deepseek-v4.1-flash-1017` via OpenRouter *(historical 0.5.0–0.6.0: `z-ai/glm-5.3-flash`)* | Low-cost, fast 1M-context model enabling multi-study 20-pair evaluations with full billing reconciliation. |
| upstream | **`v0.2.0` & `v0.1.0`:** Pearl Research (`pearl-research/fp4`), `allow_fallbacks: false` *(historical GLM: StreamLake `fp8`)* | Single pinned provider and quantization across all arms. Verified at startup and on every returned OpenRouter generation record (`0` off-pin allowed; unreturned generations are explicitly counted and disclosed). |
| declared window | `200,000` tokens (`ds-200k`: `stock` and `candidate`); `1,048,576` tokens (`ds-1m`: `stock-1m` in `stock1m`) | Imposes equal 200k context pressure on both arms in head-to-head studies, while `stock-1m` directly measures `Pi v1.10.0` at the model's native 1M window (0 compactions). |
| `maxTokens` | `16,384` | Identical per-response output limit in all arms. |
| thinking | `minimal` | Lowest reasoning level supported (`reasoning.effort: "low"` where OpenRouter requires it). |
| prices in `models.json` | Catalog price at run time | Used only for Pi's computed estimate (`piCostUsd`); headline cost (`costUsd`) is OpenRouter billed cost reconciled against API-key usage delta. |
| instruction role | `compat.supportsDeveloperRole: false` | Ensures every arm sends the system prompt with role `system` identically (`test/instruction-role.test.ts`). |

## What the harness never does

- **It never modifies model requests:** the billing proxy forwards request bytes unchanged and only records timings, status codes, body-marker flags, and generation IDs.
- **It never gives one arm different prompts or filler lengths in matched-length studies:** in all four `v0.2.0` studies (and the `v0.1.0` held-out study), every arm executes the exact same session prompts and matched fixed filler counts (`34+42` on `v3-twostep-r3`, `34+40` on `v3-hard`, `35` on `stock1m` and `pin-pressure`). *(Historical event-gated runs prior to Dec 2, 2026 varied filler length until each arm reached 3 context events.)*
- **It never exposes the API key to any agent or tool:** the host billing proxy holds the key in memory (read from a `0600` key file or stdin, never the harness environment), while each unit sees only a per-unit placeholder inside a `--unshare-net` bubblewrap sandbox.
