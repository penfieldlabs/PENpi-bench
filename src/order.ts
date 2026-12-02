/**
 * Unit order for a run: every arm runs in the same run, interleaved, in a seeded random order.
 *
 * Blocked randomization: the sessions are shuffled, and within each session the arms are shuffled.
 * The units of one session (one per arm) therefore run back to back, in random arm order, so a drift
 * in the provider over the hours of a run (load, quantization, routing) cannot line up with an arm.
 * With a worker pool of n, units start in this order; run.json records it.
 */
import { makeRng } from "./util.ts";

export interface OrderedUnit<A, S> {
	arm: A;
	session: S;
}

export function unitOrder<A extends { id: string }, S extends { id: string }>(sessions: S[], arms: A[], seed: string): Array<OrderedUnit<A, S>> {
	const rng = makeRng(`order/${seed}`);
	const out: Array<OrderedUnit<A, S>> = [];
	for (const session of rng.shuffle(sessions)) for (const arm of rng.fork(session.id).shuffle(arms)) out.push({ arm, session });
	return out;
}
