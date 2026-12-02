/**
 * The FailingCalls replay the 0.8.0 gate's criteria record ("Model calls that keep failing", "On the record"): the
 * harness's stop for model calls that keep failing (src/modelerrors.ts) run again over every stored step of finished
 * runs, as the harness runs it after each step, each step at its own end time. It counts the units and steps read,
 * the units the stop would end, and the steps that ended badly, so the criteria's figure can be re-derived from the
 * records ($0, no model call).
 *
 *   node src/failing-replay.ts <run folder>...     prints the replay as JSON
 *
 * The criteria's figure (2026-11-23): the 0.7.0 DeepSeek run, the 0.7.0 GLM gate, v3-hard, v3-twostep, r2 and r2b:
 * 201 units, 8,900 steps, no unit ended, no step ended badly.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FailingCalls, type StepErrors } from "./modelerrors.ts";

export interface ReplayStep extends StepErrors {
	startedAt?: number;
	endedAt?: number;
}

export interface Replay {
	units: number;
	steps: number;
	/** Units the stop would have ended, with its reason. */
	ended: Array<{ unit: string; reason: string }>;
	/** Steps that ended badly as the stop counts them (a row of these is what ends a unit). */
	badSteps: number;
	/** The longest row of bad steps in any unit. */
	longestRow: number;
}

/** Replays FailingCalls over one unit's steps, each at its end time; the stop's reason, or undefined. */
export function replayUnit(steps: ReplayStep[]): { reason?: string; badSteps: number; longestRow: number } {
	const t0 = steps[0]?.startedAt ?? 0;
	const f = new FailingCalls(t0);
	let badSteps = 0;
	let row = 0;
	let longestRow = 0;
	for (const s of steps) {
		const ok = s.stopReasons.some((r) => r !== "error" && r !== "aborted");
		const bad = s.timedOut ? !ok : s.requests === 0 || s.stopReasons.at(-1) === "error" || s.stopReasons.at(-1) === "aborted";
		badSteps += bad ? 1 : 0;
		row = bad ? row + 1 : 0;
		longestRow = Math.max(longestRow, row);
		const reason = f.note(s, s.endedAt ?? s.startedAt ?? t0);
		if (reason) return { reason, badSteps, longestRow };
	}
	return { badSteps, longestRow };
}

/** Replays every unit with a result.json under each run folder's units/<arm>/<session>. */
export function replayRuns(runDirs: string[]): Replay {
	const out: Replay = { units: 0, steps: 0, ended: [], badSteps: 0, longestRow: 0 };
	for (const run of runDirs) {
		const root = join(run, "units");
		if (!existsSync(root)) continue;
		for (const arm of readdirSync(root).sort())
			for (const session of readdirSync(join(root, arm)).sort()) {
				const f = join(root, arm, session, "result.json");
				if (!existsSync(f)) continue;
				const steps = ((JSON.parse(readFileSync(f, "utf8")) as { steps?: ReplayStep[] }).steps ?? []).map((s) => ({ ...s, errors: s.errors ?? [], stopReasons: s.stopReasons ?? [] }));
				out.units++;
				out.steps += steps.length;
				const r = replayUnit(steps);
				out.badSteps += r.badSteps;
				out.longestRow = Math.max(out.longestRow, r.longestRow);
				if (r.reason) out.ended.push({ unit: `${run.split("/").filter(Boolean).at(-1)}/${arm}/${session}`, reason: r.reason });
			}
	}
	return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const dirs = process.argv.slice(2);
	if (!dirs.length) {
		console.error("usage: node src/failing-replay.ts <run folder>...");
		process.exit(2);
	}
	console.log(JSON.stringify(replayRuns(dirs), null, 1));
}
