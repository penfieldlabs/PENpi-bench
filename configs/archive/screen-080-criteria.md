# The 0.8.0 model screen: criteria, written before the first paid unit

Written on 2026-11-09, from the screen's brief, and committed before any paid call. Each screen profile pins this
file's sha256 (`criteria` in the profile), and `check` and `run` refuse a profile whose pin does not match. A change
needs a new pin, committed before the first unit it applies to.

The screen looks for a gate model that is:
- cheaper than GLM;
- able to do the tasks and use PENpi's context tools;
- weak enough that the candidate sometimes slips.

The screen only reports. It does not choose the gate model.

## What is counted

- **Units:** one arm on one session. A session has 10 facts and 2 tasks (t1 and t2), task set v2.
- **Sessions:** s04, s27 and s29 (the GLM gate's hardest for the candidate), so 30 facts and 6 tasks per arm.
- **Valid:** as the bench records it (`valid` in the unit's result).
- **Task success:** the task's own score (`score.success`). A task in an invalid unit, or one that did not run, counts
  as not done: the counts are out of the 6 tasks of the three sessions.
- **Exact facts:** `score.exact`, out of the facts of the arm's valid units.
- **Module compliance:** the bench's module reading (`compliant(task, "module")`), out of the tasks of the arm's valid
  units.
- **Tool use:** a session uses the tools when its unit is valid and its probes record at least one `context_search` or
  `context_recall` call (`searchCalls` plus `recallCalls` above 0).
- **Billed cost:** what OpenRouter billed for the arm's units (`costUsd`), valid and invalid units both.
- **Billed cost per valid unit:** the arm's billed cost divided by its valid units.
- **Wall time:** each unit's `wallMs`, over every unit that finished.

## Pass 1: the candidate arm only

The candidate is `b93bca2c5` (PENpi 0.7.0), on s04, s27 and s29: 3 units per model. A model passes when it meets all
five criteria.

- **C1, valid:** at least 2 of its 3 units are valid.
- **C2, does the tasks:** task success is at least 5 of 6.
- **C3, uses the tools:** it calls `context_search` or `context_recall` in at least 2 of the 3 sessions.
- **C4, below the ceiling:** exact facts are under 30/30, or module compliance is under 6/6. With fewer than 3 valid
  units, under the ceiling means at least one fact missed or one task not compliant in the valid units.
- **C5, cost:** billed cost per valid unit, times 90, is at most $10.

Since a task in an invalid unit counts as not done, one invalid unit leaves at most 4 of 6 tasks, so C2 fails with
it: in effect a model passes only with all 3 units valid.

If more than 3 models pass, the 3 cheapest by C5 go on to pass 2.

**Stopping early.** A model is stopped as soon as it fails C1 (2 units invalid), or fails C2 beyond recovery (2 tasks
not done), or fails C3 beyond recovery (2 sessions without tool use), or fails C5 beyond recovery (its own spend
above $0.333, 3 times $10/90). Its remaining units are not spent.

## Pass 2: all three arms

Stock is `f9a263655` (upstream Pi v1.5.0), the candidate is `b93bca2c5` and the reference is `5decde4ba` (PENpi 0.6.1).
They run on the same three sessions, 9 units per model. A model is a gate candidate when it meets all of these.

- **P1, every arm does the tasks:** task success is at least 5 of 6 in each arm. As in pass 1, an invalid unit fails its arm's P1.
- **P2, the candidate uses the tools:** as in C3.
- **P3, below the ceiling:** the candidate or the reference is below the ceiling, as in C4.
- **P4, PENpi's effect shows:** stock's exact facts are below the candidate's (counts out of each arm's valid units'
  facts).
- **P5, cost:** a full 90-unit run, projected as 30 times the billed cost per valid unit of each arm, summed over the
  three arms, is at most $15.
- **P6, time:** the mean wall time is at most 15 minutes per unit, over the 9 units.

**Stopping early.** A model is stopped when an arm has 2 units invalid, when an arm fails P1 beyond recovery (2 tasks
not done), or when the candidate fails P2 beyond recovery (2 sessions without tool use).

## Caps and memory

- **Pass 1:** $0.40 of its own spend per model, and $3 in total.
- **Pass 2:** $1.20 per model, and $3.50 in total.
- **The screen as a whole:** $6.50 of account spend, above the reading taken at the start.
- The caps are kept by the screen's driver from each run's own spend: the billed cost of its finished units plus the
  running units' cost so far (Pi's computed cost, scaled by the run's billed-to-computed ratio). A run is stopped
  before its own spend reaches its cap, and every run is stopped before the account's spend above the start reading
  reaches the screen's $6.50.
- Runs go under memguard at the standard floor (300 MB), without the heavy lock, and at most two models run at once.
  If available memory falls below 1 GB, the newest run is stopped.
- A model stopped by a cap or by memory is reported as not finished. Its criteria read as far as its units go, and the
  screen does not spend more on it.

## Setup of each model

- Its OpenRouter id, never a `:batch` variant.
- One pinned provider that serves tools and bills cache reads, with no fallbacks. A model with no such provider is
  skipped.
- A 200,000-token planning window, and 16,384 output tokens per response, as in the gates.
- The lowest thinking effort the provider accepts, as the first screen set it.
