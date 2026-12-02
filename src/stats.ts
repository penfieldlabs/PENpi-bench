/**
 * Binomial confidence intervals. Wilson score interval for one proportion; Newcombe's hybrid
 * score interval (method 10) for a difference of two independent proportions. Both behave well at
 * 0 and 1 and with small n, unlike the normal approximation.
 */

/** Two-sided normal quantile for common confidence levels (and an approximation otherwise). */
export function zFor(confidence: number): number {
	const table: Record<string, number> = { "0.8": 1.281552, "0.9": 1.644854, "0.95": 1.959964, "0.99": 2.575829 };
	const hit = table[String(confidence)];
	if (hit) return hit;
	// Acklam-style rational approximation of the inverse normal CDF.
	const p = 1 - (1 - confidence) / 2;
	const t = Math.sqrt(-2 * Math.log(1 - p));
	return t - (2.515517 + 0.802853 * t + 0.010328 * t * t) / (1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t);
}

export interface Proportion {
	k: number;
	n: number;
	p: number;
	lo: number;
	hi: number;
}

export function wilson(k: number, n: number, z = 1.959964): Proportion {
	if (n === 0) return { k, n, p: Number.NaN, lo: Number.NaN, hi: Number.NaN };
	const p = k / n;
	const z2 = z * z;
	const denom = 1 + z2 / n;
	const center = (p + z2 / (2 * n)) / denom;
	const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
	return { k, n, p, lo: Math.max(0, center - half), hi: Math.min(1, center + half) };
}

export interface Difference {
	d: number;
	lo: number;
	hi: number;
}

/** CI for the difference of two proportions, k1/n1 - k2/n2 (Newcombe 1998, method 10). */
export function newcombe(k1: number, n1: number, k2: number, n2: number, z = 1.959964): Difference {
	if (n1 === 0 || n2 === 0) return { d: Number.NaN, lo: Number.NaN, hi: Number.NaN };
	const a = wilson(k1, n1, z);
	const b = wilson(k2, n2, z);
	const d = a.p - b.p;
	const lo = d - Math.sqrt((a.p - a.lo) ** 2 + (b.hi - b.p) ** 2);
	const hi = d + Math.sqrt((a.hi - a.p) ** 2 + (b.p - b.lo) ** 2);
	return { d, lo: Math.max(-1, lo), hi: Math.min(1, hi) };
}

export function pct(x: number, digits = 1): string {
	return Number.isNaN(x) ? "n/a" : `${(x * 100).toFixed(digits)}%`;
}

export function fmtProp(p: Proportion): string {
	return p.n === 0 ? "n/a" : `${pct(p.p)} [${pct(p.lo)}, ${pct(p.hi)}] (${p.k}/${p.n})`;
}

export function fmtDiff(d: Difference): string {
	if (Number.isNaN(d.d)) return "n/a";
	const s = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}`;
	return `${s(d.d)} pts [${s(d.lo)}, ${s(d.hi)}]`;
}

/**
 * Session-level paired intervals (review finding M4). Facts within one session move together (one bad
 * compaction summary can lose all ten), so treating every fact as an independent trial makes Newcombe's interval
 * too narrow for the effect size even though it ignores the pairing. These two resample or average sessions,
 * the unit that is actually independent. Reported beside Newcombe; the gate readings do not use them.
 */
export interface SessionPair {
	kA: number;
	nA: number;
	kB: number;
	nB: number;
}

/** Paired t interval over sessions: the mean of the per-session differences kA/nA - kB/nB, with a t quantile on n-1 df. */
export function pairedT(pairs: SessionPair[], confidence = 0.95): Difference & { sessions: number; degenerate: boolean } {
	const ds = pairs.filter((p) => p.nA > 0 && p.nB > 0).map((p) => p.kA / p.nA - p.kB / p.nB);
	const n = ds.length;
	// Every session's difference the same (e.g. every task passed in both arms): no spread to estimate from.
	const degenerate = n > 0 && ds.every((d) => d === ds[0]);
	if (n < 2) return { d: n ? ds[0] : Number.NaN, lo: Number.NaN, hi: Number.NaN, sessions: n, degenerate };
	const m = ds.reduce((a, b) => a + b, 0) / n;
	const sd = Math.sqrt(ds.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
	const half = tQuantile(1 - (1 - confidence) / 2, n - 1) * (sd / Math.sqrt(n));
	return { d: m, lo: m - half, hi: m + half, sessions: n, degenerate };
}

/**
 * Bootstrap over sessions (percentile interval): sessions are drawn with replacement, and each draw's statistic is
 * the pooled difference sum(kA)/sum(nA) - sum(kB)/sum(nB), the same as the published point estimate. A fixed seed
 * makes it reproducible.
 */
export function bootstrapPaired(pairs: SessionPair[], confidence = 0.95, reps = 10_000, seed = "penpi-bench session bootstrap v1"): Difference & { sessions: number; reps: number; seed: string; degenerate: boolean } {
	const ps = pairs.filter((p) => p.nA > 0 && p.nB > 0);
	const n = ps.length;
	const first = n ? ps[0].kA / ps[0].nA - ps[0].kB / ps[0].nB : 0;
	const degenerate = n > 0 && ps.every((p) => p.kA / p.nA - p.kB / p.nB === first);
	const stat = (xs: SessionPair[]) => {
		let kA = 0;
		let nA = 0;
		let kB = 0;
		let nB = 0;
		for (const x of xs) {
			kA += x.kA;
			nA += x.nA;
			kB += x.kB;
			nB += x.nB;
		}
		return kA / nA - kB / nB;
	};
	if (n === 0) return { d: Number.NaN, lo: Number.NaN, hi: Number.NaN, sessions: 0, reps, seed, degenerate };
	const rng = seededUniform(seed);
	const draws: number[] = [];
	for (let r = 0; r < reps; r++) {
		const sample: SessionPair[] = [];
		for (let i = 0; i < n; i++) sample.push(ps[Math.floor(rng() * n)]);
		draws.push(stat(sample));
	}
	draws.sort((a, b) => a - b);
	const q = (p: number) => draws[Math.min(reps - 1, Math.max(0, Math.round(p * (reps - 1))))];
	const alpha = 1 - confidence;
	return { d: stat(ps), lo: q(alpha / 2), hi: q(1 - alpha / 2), sessions: n, reps, seed, degenerate };
}

/** A small seeded uniform generator (mulberry32 on a string hash), local so stats.ts needs no other module. */
function seededUniform(seed: string): () => number {
	let h = 1779033703 ^ seed.length;
	for (let i = 0; i < seed.length; i++) {
		h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
		h = (h << 13) | (h >>> 19);
	}
	let a = h >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Student t quantile (lower-tail probability p, df degrees of freedom), by bisection on the t CDF. */
export function tQuantile(p: number, df: number): number {
	let lo = 0;
	let hi = 1000;
	for (let i = 0; i < 200; i++) {
		const mid = (lo + hi) / 2;
		if (tCdf(mid, df) < p) lo = mid;
		else hi = mid;
	}
	return (lo + hi) / 2;
}

/** Student t CDF through the regularized incomplete beta function. */
export function tCdf(t: number, df: number): number {
	const x = df / (df + t * t);
	const tail = 0.5 * incompleteBeta(x, df / 2, 0.5);
	return t >= 0 ? 1 - tail : tail;
}

function lnGamma(z: number): number {
	const g = 7;
	const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
	if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
	const zz = z - 1;
	let x = c[0];
	for (let i = 1; i < g + 2; i++) x += c[i] / (zz + i);
	const t = zz + g + 0.5;
	return 0.5 * Math.log(2 * Math.PI) + (zz + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Regularized incomplete beta I_x(a, b) (continued fraction, Numerical Recipes betacf). */
function incompleteBeta(x: number, a: number, b: number): number {
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	const front = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
	if (x > (a + 1) / (a + b + 2)) return 1 - incompleteBeta(1 - x, b, a);
	let f = 1;
	let c = 1;
	let d = 1 - ((a + b) * x) / (a + 1);
	if (Math.abs(d) < 1e-30) d = 1e-30;
	d = 1 / d;
	f = d;
	for (let m = 1; m <= 300; m++) {
		const m2 = 2 * m;
		let num = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
		d = 1 + num * d;
		if (Math.abs(d) < 1e-30) d = 1e-30;
		c = 1 + num / c;
		if (Math.abs(c) < 1e-30) c = 1e-30;
		d = 1 / d;
		f *= d * c;
		num = -((a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
		d = 1 + num * d;
		if (Math.abs(d) < 1e-30) d = 1e-30;
		c = 1 + num / c;
		if (Math.abs(c) < 1e-30) c = 1e-30;
		d = 1 / d;
		const delta = d * c;
		f *= delta;
		if (Math.abs(delta - 1) < 1e-12) break;
	}
	return (front * f) / a;
}
