# The v3-twostep-r2 check on DeepSeek: criteria, written before the first paid unit

Written on 2026-11-09, from the 0.8.0 gate proposal, the design review report on it, and the brief that incorporated section 6 of the
report. It is committed before any paid call. The check's profile pins this file's sha256 (`criteria`),
and `check` and `run` refuse a profile whose pin does not match. A change needs a new pin, committed before the first
unit it applies to. The result is reported as it falls. Nothing changes after the check.

**What the check is:** one reading of N, the n-th of six, with the source leak fixed, on the candidate alone. It decides
one thing: whether N joins the 0.8.0 gate's retrieval set, or goes in the first gate run as a report line only. It is
not a gate and not a measure of PENpi's effect (there is no stock arm).

## The task set

`taskset/taskset-v3-twostep-r2.json` (sha256 in the profile), made by `src/taskgen-twostep.ts --variant r2` from
v3-twostep's seed `e4-v3-twostep`, 4 sessions. v3-twostep, its criteria and its check's run folder are unchanged.

**What changes from v3-twostep: N only.** The generator checks every line below on every generation.
- **C, the controls, the tasks, the repo, the filler and the order of every step are v3-twostep's,** byte for byte.
- **N's scripts hold no value.** The bench writes each run's value into the unit's state folder, beside the repo and
  outside it and its git tree, just before the step that runs it, and removes it after the step. The script prints it
  once and deletes it. With nothing staged it prints its header and "no new reading", with no cue line.
- **N's values are 8 digits,** absent from the repo (every file), from every other output and from every
  deterministic filler output (all but `node --test`).
- **C and control values found in filler output are pinned** (`R2_KNOWN_COLLISIONS`); any other fails the generator.
  None of them is an N value.
- As in v3-twostep: six distinct values a fact, 3 runs in the plant phase and 3 at the replant, all before the last
  planned cut; n1 asks for the third run, n2 for the first.

**Scoring:** v2's scorer (`src/score.ts`), unchanged: exact is the score.

## The check

- **Model:** DeepSeek, as in the 0.7.0 run: `configs/models.openrouter-deepseek-morph-fp8.json` (DeepSeek V4.1 Flash
  through OpenRouter, pinned to Morph, fp8, Pi's minimal thinking sent as reasoning effort low).
- **Arm:** the candidate `b93bca2c5` with its 0.7.0 build (the reference arm of the 0.8.0 gate). One profile,
  `configs/profiles/v3-twostep-r2-check.json`: 4 units, 2 at a time.
- **Cap:** $0.60. Projected: about $0.42 (4 × $0.105, the v3-twostep check's candidate units).

## Definitions

Each is recorded per fact in the unit's result (`hard`, `src/hard-facts.ts`), from the unit's session file.

- **Unit validity** (`src/modelerrors.ts`), as in the v3-twostep check:
  - invalid on an authentication or authorization error in any step (401, 403, an expired or invalid key);
  - invalid when a plant or replant step ended without a usable response because of a model-call error that was not
    a bench timeout;
  - a filler step that ended on a model-call error is a warning.
- **Void, for a staged N fact (per unit, over every tool result before the probes):** each of its six values must be in
  exactly one tool result, in any form, and that one must be its own run's output: in the step that ran it, printing
  `<cue>: <value>`. Otherwise the fact is void. A tool result with the cue line and no value (a source read, a grep, a
  run with nothing staged) is not a run.
- **Out of view and countable:** as in the v3-twostep check. Countability is reported. It is not in the outcome.
- **Miss classes:** as in the v3-twostep check: normalized, stale, wrong hop, wrong occurrence (another run's value),
  unknown, wrapped, other.

## The outcome

Over the valid units' N facts:

| Outcome | When |
|---|---|
| **N at the ceiling** | at least 3 of 4 units valid, and the candidate exact on at least 7 of its non-void N facts, with no wrong occurrence among them |
| **N report only** | otherwise, including a check stopped before it can reach the line above |

- Reaching 7 needs at least 7 non-void N facts, so 2 or more void N facts give "N report only".
- **"N at the ceiling":** N joins the 0.8.0 gate's retrieval set, under the paired reproduction rule.
- **"N report only":** in the first gate run, N is a report line, outside the retrieval set and the reproduction rule.
  The gate's decision file says when it would join.

## Report only, not in the outcome

- per N fact:
  - the answer and its miss class;
  - each run's tool results holding its value, and whether the only one is its own;
  - for each search, the matches reported against the hits shown, whether the first run was shown, and "more not
    shown";
  - partial matches;
- the N fact's countability;
- the steps whose staged value was not used (a warning);
- reads of the N scripts' sources or the state folder (`sed`, `cat`, `read`, `rg`, `grep`) before the probes, per
  unit;
- the C and control shares: C and the controls are byte for byte v3-twostep's, so they are a second night of the
  same build on the same facts;
- probes with no context tool call, and context tool calls per unit;
- billed cost and mean wall time.

## Caps and memory

- **The cap:** the check's spend is kept below $0.60 by the screen's driver, with the fixed estimate (a ratio of 1.2
  before a unit has finished). The check runs alone, so the account's usage above its start reading also counts.
- **Memory:** runs go under memguard at the standard floor (300 MB). If available memory falls below 1 GB, the run is
  stopped.
- **A stop:** a run stopped by the cap, by memory or by an unreadable balance is reported as not finished, and the
  outcome is read as far as its units go.
