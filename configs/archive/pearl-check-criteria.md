# The check before the 0.9.0 gate: criteria

Written before the run, and pinned by sha256 in both of its profiles.

**What it is:** three units of the PENpi 0.9.0 release candidate, on DeepSeek V4.1 Flash 1017 through OpenRouter, pinned to Pearl Research fp8 with no fallbacks (`configs/models.openrouter-deepseek-pearl-research-fp8.json`, thinking minimal). Their only purpose is to check, before the full gate, that the candidate counts on the exact path there and that the exact rules work on that provider. They decide nothing about the release.
- **The units:**
  - v2 s16 and s05, the two shortest the 0.8.0 build ran on Pearl (the Pearl screen: 6.5 and 6.2 minutes, $0.0574 and $0.0666 billed);
  - v3-twostep-r2 s02, the longest of the gate's units in the 0.8.0 gate (65 steps, 204 requests).
- **One arm:** `candidate`, with the gate model's tokenizer file placed (`tokenizerFiles`, `PENPI_TOKENIZER=local`).
- **The profiles:** `configs/profiles/pearl-check-v2.json` and `pearl-check-v3-twostep-r2.json`.
- **The driver:** run only by `scripts/pearl-check.mjs`, one profile after the other.

**The cap:** $0.60 for both runs together, read as the Pearl screen's driver reads it:
- the spend is the larger of two figures:
  - the key's usage above its start reading;
  - the billed total of the finished units, plus the running units' estimate;
- at the cap less $0.03, the running run is stopped and nothing more starts.

**The early stop:** a finished unit whose engine log shows no exact counting line for `ds-v41flash` stops the check. That is a bench or build fault, and the rest would read nothing.

**The reading** (`src/pearl-check.ts`), over the units that finished:
1. **The counting line:** `"path":"exact"`, entry `ds-v41flash`, not an assumed name, and no fallback line, in every unit.
2. **The exactness gate:** "exactness gate set for …" in every unit, and never "exactness gate dropped".
3. **"exact count off":** the number of lines, and their share of the requests after the gate set. This is a figure for the engine's tolerance, not a condition. Over 25% is flagged.
4. **No evidence and no detection:**
   - no silent-truncation evidence or detection line;
   - no named truncated answer;
   - no per-request `silent` count above 0.

   These units are honest, so any of them is a false detection.
5. **The replayed reasoning is rendered.** The measure is prompt growth minus the turn's output, over consecutive requests with only tool results between them. It is fitted on the tool results' length over the turns without reasoning, and the turns with at least 300 characters of reasoning are compared with the turns without, on what is left.
   - **Rendered:** the turns with reasoning are no more than R/8 below, where R is their median reasoning in characters.
   - **Dropped:** more than R/5 below.
   - **Unclear:** in between.
   - **Too few:** fewer than 20 pairs on either side, which is no reading.

**PASS** when every unit is valid and items 1, 2, 4 and 5 hold. Otherwise **FAIL**, with the item and the unit named.
- **A FAIL on item 1:** a bench or build fault, to fix before the gate.
- **A FAIL on items 2, 4 or 5:** the engine's to look at, before the gate.
