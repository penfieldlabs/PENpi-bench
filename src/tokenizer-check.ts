/**
 * The candidate's tokenizer files (for the 0.9.0 gate). A unit runs offline in its sandbox, so a tokenizer the
 * engine would download on first use can't be fetched there; the bench places the pinned file in the unit's agent
 * folder before the agent starts, where the engine looks in "local" mode (`<agent dir>/cache/penpi/tokenizers/<sha256>`,
 * the candidate's download.ts). The start check loads it there, in the sandbox the units get, with no network.
 *
 * The file itself comes from a bench-side folder of verified files named by sha256 (fetched once, outside any unit, from
 * the pinned revision in the candidate's own table).
 */
import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv, BWRAP, bwrapArgs, nodeRuntime } from "./isolation.ts";
import { sha256File } from "./util.ts";

export interface TokenizerPin {
	sha256: string;
	size: number;
}

/** Where the candidate's engine reads a cached tokenizer file (its download.ts tokenizerCacheDir). */
export const tokenizerCache = (agentDir: string) => join(agentDir, "cache", "penpi", "tokenizers");

/**
 * Copies each pinned file from `from` into the agent folder's cache, after checking its size and sha256. Throws on a
 * mismatch. Always a copy, never a link: the engine refuses a cached path that isn't a regular file (a symlink reads as
 * a hash mismatch, and the unit falls back to the estimate). So a source that is a link is refused, anything already at
 * the destination is removed first (copyFileSync would write through a symlink there and leave the link), and the
 * placed file must be a regular file of its own, with one link and not the source's inode.
 */
export function placeTokenizers(agentDir: string, from: string, pins: TokenizerPin[]): string[] {
	const dir = tokenizerCache(agentDir);
	mkdirSync(dir, { recursive: true });
	return pins.map((p) => {
		const src = join(from, p.sha256);
		const st = existsSync(src) ? lstatSync(src) : undefined;
		if (!st?.isFile() || st.size !== p.size) throw new Error(`tokenizer ${p.sha256.slice(0, 12)}: ${src} is not a file of ${p.size} bytes`);
		if (sha256File(src) !== p.sha256) throw new Error(`tokenizer ${p.sha256.slice(0, 12)}: ${src} does not hash to its pin`);
		const dest = join(dir, p.sha256);
		rmSync(dest, { force: true });
		copyFileSync(src, dest, constants.COPYFILE_EXCL);
		const placed = lstatSync(dest);
		if (!placed.isFile() || placed.nlink !== 1 || placed.ino === st.ino)
			throw new Error(`tokenizer ${p.sha256.slice(0, 12)}: the placed file is not a copy of its own`);
		if (sha256File(dest) !== p.sha256) throw new Error(`tokenizer ${p.sha256.slice(0, 12)}: the placed copy does not hash to its pin`);
		return dest;
	});
}

export interface StartCheck {
	ok: boolean;
	path?: "exact" | "fallback";
	entry?: string;
	reason?: string;
	tokens?: number;
	/** The loader's own line, for the record. */
	raw: string;
}

/**
 * Loads the model's tokenizer as a unit's candidate would: a fresh agent folder with the pinned files placed (none
 * with `place: false`, the negative control), the build read-only, no network (--unshare-net), PI_OFFLINE=1 and
 * PENPI_TOKENIZER=local, through the build's own loader (scripts/tokenizer-load.mjs).
 */
export function startCheck(a: { benchRoot: string; build: string; model: string; from: string; pins: TokenizerPin[]; place?: boolean }): StartCheck {
	const scratch = mkdtempSync(join(tmpdir(), "tokenizer-check-"));
	try {
		const agentDir = join(scratch, "agent");
		mkdirSync(agentDir);
		if (a.place !== false) placeTokenizers(agentDir, a.from, a.pins);
		const env = agentEnv(process.env, { HOME: scratch, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PENPI_TOKENIZER: "local" });
		const args = bwrapArgs({ rw: [scratch], ro: [a.build, join(a.benchRoot, "scripts"), ...nodeRuntime()], hide: [], cwd: agentDir, env, net: false });
		let raw: string;
		try {
			raw = execFileSync(BWRAP, [...args, process.execPath, join(a.benchRoot, "scripts/tokenizer-load.mjs"), a.build, agentDir, a.model], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
		} catch (e) {
			raw = String((e as { stdout?: string }).stdout ?? "").trim() || `the loader failed: ${String((e as { stderr?: string }).stderr ?? e).trim().split("\n").at(-1)}`;
		}
		let r: Partial<StartCheck> = {};
		try {
			r = JSON.parse(raw.split("\n").at(-1) ?? "");
		} catch {
			r = { path: undefined, reason: raw };
		}
		return { ok: r.path === "exact", path: r.path, entry: r.entry, reason: r.reason, tokens: r.tokens, raw };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
