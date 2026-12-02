/**
 * The candidate's counting path, read from its engine log (for the 0.9.0 gate): the exact path (the model's own
 * tokenizer) or the fallback (the estimate). The 0.9.0 gate reads the candidate on the exact path for its model; a unit
 * that counted on the fallback ran the wrong path, a bench fault (the tokenizer file not placed, or not loadable in the
 * sandbox), read as REPEAT RUN and never as a candidate-only trigger (src/gate.ts readGate, `countingPath`).
 *
 * UNTIL THE ENGINE'S LINE: the line is not in the candidate yet. The engine is to log one line per session naming the
 * path; until its form is fixed, this reads the form below, the engine's telemetry line with a record of its own:
 *
 *   <time> telemetry {"k":"counting","path":"exact","entry":"ds-v41flash"}
 *   <time> telemetry {"k":"counting","path":"fallback","reason":"offline"}
 *
 * When the engine's line lands, COUNTING_RECORD is the one place to change, with this file's test.
 */
import { existsSync, readFileSync } from "node:fs";

export type CountingPath = "exact" | "fallback";

/** The telemetry record's kind that names the counting path (assumed; see above). */
export const COUNTING_RECORD = "counting";

export interface CountingReading {
	/** The path of the session, or undefined with no line. Fallback if any line of the log names it. */
	path?: CountingPath;
	entry?: string;
	reason?: string;
	/**
	 * How many counting lines the log holds. The engine writes one when a session's path settles and another each time
	 * it changes (a model switch, or a worker that fails after it was ready: exact, then fallback), and a restarted
	 * agent writes its own. So more than one means a change or a restart. The engine's last line is the path in force;
	 * `path` reads any fallback line as fallback, since part of the unit then counted on it.
	 */
	lines: number;
}

/** Reads every counting line of an engine log's text. */
export function readCountingPath(log: string): CountingReading {
	const out: CountingReading = { lines: 0 };
	for (const l of log.split("\n")) {
		const i = l.indexOf(" telemetry {");
		if (i < 0) continue;
		let rec: { k?: unknown; path?: unknown; entry?: unknown; reason?: unknown };
		try {
			rec = JSON.parse(l.slice(i + " telemetry ".length));
		} catch {
			continue;
		}
		if (rec.k !== COUNTING_RECORD || (rec.path !== "exact" && rec.path !== "fallback")) continue;
		out.lines++;
		if (out.path !== "fallback") {
			out.path = rec.path;
			out.entry = typeof rec.entry === "string" ? rec.entry : undefined;
			out.reason = typeof rec.reason === "string" ? rec.reason : undefined;
		}
	}
	return out;
}

/** A unit's counting-path fault against the path expected, or undefined when it counted on that path. */
export function countingFault(engineLogPath: string, expected: CountingPath): string | undefined {
	if (!existsSync(engineLogPath)) return `no engine log, so no counting path (expected ${expected})`;
	const r = readCountingPath(readFileSync(engineLogPath, "utf8"));
	if (!r.path) return `the engine log names no counting path (expected ${expected})`;
	if (r.path !== expected) return `counted on the ${r.path} path${r.reason ? ` (${r.reason})` : ""}, not the ${expected} path`;
	return undefined;
}
