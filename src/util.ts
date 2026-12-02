/**
 * Shared helpers: a seeded PRNG (no Math.random anywhere in the harness), hashing, JSON IO, and the
 * size-capping used when writing event logs.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** cyrb128: string -> four 32-bit seeds. */
function cyrb128(str: string): [number, number, number, number] {
	let h1 = 1779033703;
	let h2 = 3144134277;
	let h3 = 1013904242;
	let h4 = 2773480762;
	for (let i = 0; i < str.length; i++) {
		const k = str.charCodeAt(i);
		h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
		h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
		h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
		h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
	}
	h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
	h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
	h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
	h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
	h1 ^= h2 ^ h3 ^ h4;
	h2 ^= h1;
	h3 ^= h1;
	h4 ^= h1;
	return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
}

export interface Rng {
	/** Uniform float in [0, 1). */
	next(): number;
	/** Integer in [0, n). */
	int(n: number): number;
	/** Integer in [lo, hi] inclusive. */
	range(lo: number, hi: number): number;
	pick<T>(items: readonly T[]): T;
	shuffle<T>(items: readonly T[]): T[];
	/** n characters from an alphabet. */
	chars(n: number, alphabet: string): string;
	hex(n: number): string;
	/** Independent stream derived from this seed and a label (order-independent). */
	fork(label: string): Rng;
	readonly seed: string;
}

/** sfc32 seeded from a string. Deterministic across platforms (integer arithmetic only). */
export function makeRng(seed: string): Rng {
	let [a, b, c, d] = cyrb128(seed);
	const next = (): number => {
		a >>>= 0;
		b >>>= 0;
		c >>>= 0;
		d >>>= 0;
		let t = (a + b) | 0;
		a = b ^ (b >>> 9);
		b = (c + (c << 3)) | 0;
		c = (c << 21) | (c >>> 11);
		d = (d + 1) | 0;
		t = (t + d) | 0;
		c = (c + t) | 0;
		return (t >>> 0) / 4294967296;
	};
	for (let i = 0; i < 15; i++) next();
	const rng: Rng = {
		seed,
		next,
		int: (n) => Math.floor(next() * n),
		range: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
		pick: (items) => items[Math.floor(next() * items.length)],
		shuffle: (items) => {
			const out = items.slice();
			for (let i = out.length - 1; i > 0; i--) {
				const j = Math.floor(next() * (i + 1));
				[out[i], out[j]] = [out[j], out[i]];
			}
			return out;
		},
		chars: (n, alphabet) => {
			let s = "";
			for (let i = 0; i < n; i++) s += alphabet[Math.floor(next() * alphabet.length)];
			return s;
		},
		hex: (n) => rng.chars(n, "0123456789abcdef"),
		fork: (label) => makeRng(`${seed}/${label}`),
	};
	return rng;
}

export const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
export const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export function sha256(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

export function sha256File(path: string): string {
	return sha256(readFileSync(path));
}

export function readJson<T = unknown>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJson(path: string, value: unknown, pretty = true): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, pretty ? 2 : undefined)}\n`);
}

export function writeText(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rough provider-neutral token estimate used for logging (chars / 4, rounded up). */
export function approxTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

/**
 * Copy of a record with every string longer than `max` replaced by head + marker + tail. Used for
 * event logs: Pi's session file keeps the full text, the log keeps the shape and the sizes.
 */
export function capStrings<T>(value: T, max: number): T {
	if (max <= 0) return value;
	const visit = (v: unknown): unknown => {
		if (typeof v === "string") {
			if (v.length <= max) return v;
			const keep = Math.floor(max / 2);
			return `${v.slice(0, keep)}…[bench: ${v.length - 2 * keep} of ${v.length} chars elided]…${v.slice(-keep)}`;
		}
		if (Array.isArray(v)) return v.map(visit);
		if (v && typeof v === "object") {
			const out: Record<string, unknown> = {};
			for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = visit(x);
			return out;
		}
		return v;
	};
	return visit(value) as T;
}

/** Text of a Pi/OpenAI content value (string or block array). */
export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			const b = block as { type?: string; text?: string };
			return b && (b.type === "text" || b.type === undefined) && typeof b.text === "string" ? b.text : "";
		})
		.join("");
}

export function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function quantile(sorted: number[], q: number): number {
	if (sorted.length === 0) return Number.NaN;
	const pos = (sorted.length - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function median(xs: number[]): number {
	return quantile(xs.slice().sort((a, b) => a - b), 0.5);
}

export function mean(xs: number[]): number {
	return xs.length === 0 ? Number.NaN : xs.reduce((s, x) => s + x, 0) / xs.length;
}

export function sum(xs: number[]): number {
	return xs.reduce((s, x) => s + x, 0);
}

export function nowIso(): string {
	return new Date().toISOString();
}

/**
 * SHA-256 of a directory tree: every file under `root` (node_modules and .git skipped), sorted by relative path, each
 * hashed, then the list "<path>\0<sha256>\n" hashed. Identifies the whole engine an entry file imports, not just the
 * entry file.
 */
export function treeSha256(root: string): { sha256: string; files: number } {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			if (e.name === "node_modules" || e.name === ".git") continue;
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) files.push(p);
		}
	};
	walk(root);
	const list = files.map((f) => `${relative(root, f).split(sep).join("/")}\0${sha256File(f)}\n`).sort();
	return { sha256: sha256(list.join("")), files: files.length };
}

