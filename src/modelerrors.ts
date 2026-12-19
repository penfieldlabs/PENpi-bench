/**
 * Model-call errors outside the probes (after the v3-hard check, whose key expired mid-unit): a unit is invalid, not
 * scored, when
 *   - any step got an authentication or authorization error (401, 403, an expired or invalid key): every answer after
 *     it may be missing, and the unit says nothing about the model;
 *   - a plant step (the plant phase, and task set v3-hard's replant) ended without a usable response because of a
 *     model-call error: its facts may never have entered the session.
 * The bench's own step timeouts (timedOut) are left to the existing rules (decision `timeouts`), and a filler step
 * that ended on a model-call error is a warning: the filler's target and rule C already decide whether the filler did
 * its job. The probes have their own check in unit.ts.
 */
export const AUTH_ERROR = /\b(401|403)\b|api key|unauthori[sz]ed|forbidden|invalid_token/i;

export interface StepErrors {
	id: string;
	phase: string;
	requests: number;
	stopReasons: string[];
	errors: string[];
	timedOut?: boolean;
}

export function modelCallProblems(steps: StepErrors[]): { invalid: string[]; warnings: string[] } {
	const invalid: string[] = [];
	const warnings: string[] = [];
	const auth = steps.filter((s) => s.errors.some((e) => AUTH_ERROR.test(e)));
	if (auth.length) invalid.push(`authentication errors from the model provider in ${auth.length} step(s) (${auth.slice(0, 5).map((s) => s.id).join(", ")}${auth.length > 5 ? ", ..." : ""}): ${auth[0].errors.find((e) => AUTH_ERROR.test(e))?.slice(0, 120)}`);
	const failed = (s: StepErrors) => !s.timedOut && (s.requests === 0 || s.stopReasons.at(-1) === "error" || s.stopReasons.at(-1) === "aborted");
	const plant = steps.filter((s) => s.phase === "plant" && failed(s));
	if (plant.length) invalid.push(`plant steps without a usable response (model-call error): ${plant.map((s) => `${s.id}:${s.stopReasons.at(-1) ?? "no request"}`).join(", ")}`);
	// Plant files are deleted immediately after the plant/replant phase, so a timed-out plant step can never be recovered.
	const plantTimedOut = steps.filter((s) => s.phase === "plant" && s.timedOut);
	if (plantTimedOut.length) invalid.push(`plant steps timed out before plant files were removed: ${plantTimedOut.map((s) => s.id).join(", ")}`);
	const filler = steps.filter((s) => s.phase === "filler" && failed(s));
	if (filler.length) warnings.push(`filler steps that ended on a model-call error: ${filler.map((s) => s.id).join(", ")}`);
	return { invalid, warnings };
}

/**
 * The stop for model calls that keep failing (the 0.8.0 gate, criteria "Model calls that keep failing"): a unit ends,
 * invalid ("model calls failing"), once FAILING_STEPS steps in a row ended on a model-call error after Pi's retries,
 * or once no request has succeeded for FAILING_MS. A step succeeded when one of its responses ended other than on an
 * error or an abort. A step the bench timed out adds to the row when none of its responses was good (a provider that
 * stops answering times out every step), and restarts the clock, since it was still running; a timed-out step with a
 * good response, such as a probe cut off while generating, resets the row as any good step does. Without it a provider outage held a
 * unit for hours: Pi retries each request and the filler moves on to the next step (src/armfail.ts runFiller).
 */
export const FAILING_STEPS = 3;
export const FAILING_MS = 10 * 60_000;

export class FailingCalls {
	private row = 0;
	private lastOk: number;
	constructor(now = Date.now()) {
		this.lastOk = now;
	}
	/** After each step: the reason to end the unit, or undefined. */
	note(s: StepErrors, now = Date.now()): string | undefined {
		const ok = s.stopReasons.some((r) => r !== "error" && r !== "aborted");
		const failed = s.timedOut ? !ok : s.requests === 0 || s.stopReasons.at(-1) === "error" || s.stopReasons.at(-1) === "aborted";
		if (ok || s.timedOut) this.lastOk = now;
		this.row = failed ? this.row + 1 : 0;
		const last = s.errors.at(-1)?.slice(0, 120) ?? s.stopReasons.at(-1) ?? "no request";
		if (this.row >= FAILING_STEPS) return `model calls failing: ${this.row} steps in a row ended with no good response, on a model-call error after Pi's retries or the bench's timeout (the last, ${s.id}: ${s.timedOut && !s.errors.length ? "timed out" : last})`;
		if (now - this.lastOk >= FAILING_MS) return `model calls failing: no request succeeded for ${Math.round((now - this.lastOk) / 60_000)} minutes (at ${s.id}: ${last})`;
		return undefined;
	}
}
