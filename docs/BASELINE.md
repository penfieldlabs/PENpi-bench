# The baseline: what "stock" means, and every setting the harness changes

**Stock** is upstream Pi at the commit the candidate is based on, with Pi's defaults, its built-in compaction (an
LLM summary of older messages when the context nears the window) and no context engine, under the settings below.
The one that shapes the comparison most is the model's window: it is declared at 200,000 tokens although
DeepSeek V4.1 Flash (`1,048,576`) and GLM-5.3-Flash (~1M) both accept ~1M tokens, so stock compacts at 183,616 tokens ("The model", below). That is why stock compacts
in these sessions at all; on the model's real window it would compact 0 times in a session this long. So stock is
Pi's defaults under a 200k window, not Pi as a user would run this model.

The **candidate** is the PENpi release candidate's own build with its built-in context engine on its shipping
defaults; the harness changes nothing in it beyond the common settings below. It loads only the engine, through the
build's engine-only entry: its units offer the model seven tools (Pi's four and the engine's three) and no memory
layer. PENpi as shipped also has Penfield's memory (its tools through MCP, its memory instructions and recalled
memory in the prompt) and `search_transcript`, which the gate never sees; see METHODS.md for why. (In prototype
mode, an **engine** arm loads an engine file into the stock build, with compaction off.)

Everything below applies to **both arms**, unless the table says otherwise. Each line is a deliberate change from
what a user running `pi` in a terminal would get, with the reason. If a change could favour one arm, it says so.

The 0.7.0 gate adds a third arm, **reference**: the previous PENpi release (0.6.1), configured exactly as the
candidate (its own build, the engine-only entry, its shipping defaults, nothing else set). Wherever a row below says
"candidate", it holds for the reference arm too, and "both" means every arm.

## Stock: Pi v1.6.0 (the 0.10.0 head-to-head study)

For `0.10.0` (`configs/profiles/penpi-0100-vs-stock.json`), stock is upstream Pi `v1.6.0` (`faac585884ae`, the exact
base commit of PENpi `0.10.0`, built by `scripts/build-pi.sh` with the release's own model data):

- **Settings defaults:** compaction on (`reserveTokens: 16,384`, `keepRecentTokens: 20,000`), `cacheWarming: "idle"`
  (forced `"off"` by the harness in both arms; PENpi `0.10.0` already defaults `"off"`), `enableInstallTelemetry: true`
  (forced `false` by the harness in both arms; PENpi `0.10.0` already defaults `false`).
- **Instruction role:** Pi `v1.6.0` sends OpenRouter reasoning models the system prompt as `system` (`compat.supportsDeveloperRole: false` is still pinned in every model file for consistency across versions).

## Stock: Pi v1.5.0 (the 0.7.0 gate)

Stock moves from Pi v1.4.0 to v1.5.0 (`f9a263655`, built by `scripts/build-pi.sh` with the release's own model data).
What that changes for stock, from upstream's source:

- **Settings defaults:** none. `settings-defaults.ts` is the same file in both releases: compaction on, reserve 16,384,
  keep-recent 20,000, retry 3 / 2,000 / 60,000, cache warming "streaming". Stock still compacts at 183,616 tokens.
- **The system prompt** is shorter and reworded: about 580 characters less per request, and the edit tool's guidance
  asks for one call per file with short, unique matches. Every request of every arm built on 1.5.0 carries it; the
  reference arm (0.6.1, on Pi 1.4.0) carries 1.4.0's.
- **Tool arguments** are checked by Pi's new schema validator, which converts what it can (a number or a boolean given
  as a string, a single value where a list is expected) and refuses the rest before the call.
- **Session writes:** a failed write is rolled back, so later entries never point at one that is not on disk.
- **Active tools** keep their order as a set: reordering the same names does not change the prompt.
- **Not used by the bench:** branch summaries (`/tree`), the model catalog (both arms run on the bench's own models
  file), OAuth, the login dialog and the terminal UI.

## Agent settings (`configs/arms.json`, written to each unit's private `settings.json`)

| setting | Pi default | harness | arms | why |
|---|---|---|---|---|
| `compaction.enabled` | `true` | `true` | stock | Pi's default, set explicitly so the harness can check it (`get_state.autoCompactionEnabled`); a unit whose agent reports otherwise is invalid. |
| `compaction.enabled` | `true` | `false` | engine (file, prototype) | The engine replaces compaction; it refuses to run with compaction on. |
| `compaction.*` | the build's default | not set | candidate | The candidate's build decides how its engine relates to compaction; the harness does not check it. |
| `compaction.reserveTokens`, `keepRecentTokens` | 16,384 and 20,000 | not set (defaults) | stock | Stock compacts when the context passes the declared window minus 16,384 (183,616 at the 200k window) and keeps the last ~20,000 tokens. |
| `cacheWarming` | `"streaming"` (to v1.5.0); `"idle"` (Pi v1.5.1–v1.6.0, PENpi 0.8.0–0.9.0); `"off"` (PENpi 0.10.0+) | `"off"` | both | Background cache-refresh requests while the agent is idle cost money, are not part of the session and depend on timing. Off in both arms, so neither is billed for them. |
| `enableInstallTelemetry` | `true` (Pi; `false` in PENpi 0.10.0+) | `false` | both | An anonymous version ping after updates. Units run offline and must call nothing but the model. |
| `quietStartup` | `false` | `true` | both | Startup banner only; RPC mode never shows it to the model. |
| `retry.maxRetries`, `retry.baseDelayMs`, `retry.maxAgentDelayMs` | 3, 2,000, 60,000 (v1.1.0–v1.6.0) | 8, 2,000, 30,000 (r2, 0.6.0, and 0.10.0, `configs/arms-release-gate-r2.json`; 0.7.0, `configs/archive/arms-release-gate-070.json`) | every arm | The r2 rerun, and the 0.6.0 and 0.10.0 studies, which kept r2's arms file. On 2026-10-25 15 to 30% of replies each hour were 429s, and Pi's default (four 429s in a row end a probe) dropped two pairs. The longer retry budget waits about 150 s before a request gives up, against about 14 s; a failed attempt is dropped from what the model sees, so it changes the waiting, not the context. The same in both arms by construction (`common.settings`); it also covers stock's compaction summary calls. The Oct 18 and Oct 25 runs and the high-thinking run used Pi's default. So for r2 and the 0.6.0, 0.7.0, and 0.10.0 runs, "stock = Pi's defaults" holds except for this row. |
| engine options | none | none | candidate | Its built-in engine runs exactly as shipped. |
| engine entry | PENpi's full extension (engine, Penfield memory, MCP) | `-e .pi/extensions/penpi/engine-only.ts` | candidate | The engine alone. Memory would carry facts across sessions and arms; the bench measures the context engine within one session. |
| engine options | none | `{}` | engine (file, prototype) | None: the engine file runs with its own defaults. |

## Command line and environment (`src/unit.ts`)

| | value | why |
|---|---|---|
| `--mode rpc` | | The harness drives the agent over Pi's RPC mode (one prompt at a time, every event recorded). |
| `--provider`, `--model`, `--thinking` | from the model role | The model under test (below). |
| `--session-dir` | the unit's own directory | Each unit has a fresh session; the session file is kept as raw data. |
| `--no-extensions` | | No discovered, configured or built-in extension (so no MCP server and no third-party plugin). A prototype engine arm loads exactly one extension, the generated engine wrapper, with `-e`; the candidate loads exactly one, its build's `.pi/extensions/penpi/engine-only.ts`, with `-e`. |
| `--no-skills`, `--no-prompt-templates`, `--no-themes` | | Nothing from the machine the benchmark runs on may reach the model. |
| `--no-context-files` | | No `AGENTS.md` or `CLAUDE.md` is loaded: the scratch repos have none, and the host's must not leak in. |
| `--no-approve` | | Project-local files are not trusted (nothing in the scratch repo can configure the agent). |
| `HOME`, `PI_CODING_AGENT_DIR` | private per unit | No global settings, keys or history from the host. |
| `PENPI_ENGINE_LOG` | `<unit dir>/engine.log` (candidate only) | Switches on the engine's log and its per-request telemetry (status `context-engine.telemetry`). A candidate unit without the log or without cut entries is invalid. |
| `PI_OFFLINE=1`, `PI_SKIP_VERSION_CHECK=1`, `PI_TELEMETRY=0` | | No network activity except model requests (no catalog refresh, no version check, no telemetry headers). |
| prompt timeout | 900 s per prompt | A prompt that runs longer is aborted and recorded; a probe that ends this way makes the unit invalid. |

## The model (`configs/models.openrouter-deepseek-pearl-research-fp4.json`; historical GLM in `configs/models.openrouter-glm.json`)

| | value | why |
|---|---|---|
| model | **0.10.0:** DeepSeek V4.1 Flash (`deepseek/deepseek-v4.1-flash-1017`) via OpenRouter; **0.5.0–0.6.0:** GLM-5.3-Flash (`z-ai/glm-5.3-flash`) | Fast, low-cost long-context models suitable for 30 paired long sessions per study. |
| upstream | **0.10.0:** Pearl Research (`pearl-research/fp4`), `allow_fallbacks: false`; **0.5.0–0.6.0:** StreamLake (`streamlake/fp8`), `allow_fallbacks: false` | One provider, one quantization, for every request of both arms. A paid run checks at startup that the pinned tag resolves to a live endpoint at that quantization, and checks every returned OpenRouter generation record for serving provider and endpoint id (`0` off-pin allowed). Generations OpenRouter does not return (`21` of `6,218` on `0.10.0`; `67` on r2) cannot be checked and are explicitly counted in the summary's "Provider pin" table. |
| declared window | 200,000 tokens (native ~1M: DeepSeek `1,048,576`, GLM ~1M) | Both arms plan for the same window: the engine's default ceiling is 200,000, and stock Pi compacts at declared window minus 16,384. On the real 1M window stock Pi would compact 0 times in a session of this length, and the comparison would not test what happens when content leaves the window. **This is the setting that most shapes the comparison**; see LIMITATIONS.md. |
| `maxTokens` | 16,384 | Output limit per response, same for both arms. |
| thinking | `minimal` | Lowest reasoning level accepted for both models (sent as `reasoning.effort: "low"` for DeepSeek where OpenRouter requires it; `-high` arms run at `high`). |
| prices in `models.json` | Catalog price at run time (`pearl-research/fp4` for 0.10.0; StreamLake for GLM) | Only for Pi's own cost computation (`piCostUsd`). `costUsd` is what OpenRouter billed. |
| instruction role | `compat.supportsDeveloperRole: false` in every model file (from 0.9.0) | Pi to v1.5.1 sent the system prompt as `developer` to OpenRouter models it detected as reasoning models, while v1.6.0 sends `system`. Set false in every model file so every arm sends `system` identically (`test/instruction-role.test.ts`). |

## What the harness never does

- It never changes a request: the engine wrapper (prototype mode) and the engine's own telemetry only observe (it reports per-request telemetry through Pi's UI
  status channel), and the billing proxy forwards bytes unchanged.
- It never gives one arm a prompt the other does not get: both arms run the same task-set session, prompt for
  prompt. Only the filler length differs, because each arm runs until its own three context events (see METHODS.md).
- It never stores the API key: Pi reads `$OPENROUTER_API_KEY` at request time; the proxy forwards the header and
  records only times, paths, status codes and generation ids.
