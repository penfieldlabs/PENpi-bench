/**
 * git on a tree the bench does not control (fixes-3): an agent build, whose install scripts ran code of their own while
 * it was built, or this checkout. A repository's own .git/config can make git run a program (core.fsmonitor, hooks, a
 * clean filter named in .gitattributes), so the bench never runs git on such a tree with the host's access: git runs
 * inside bwrap with the tree read-only, nothing else of the user's (every tree units get empty stays hidden, and so do
 * the run's own folders, as in a unit's sandbox: `hide`, by default the run's list from src/isolation.ts setRunHide; a
 * build passes its own), no network and the allowlisted environment, with fsmonitor and hooks switched off and no
 * optional locks (so `git status` does not rewrite the index). Without bwrap (a machine where isolation is not
 * available, `--unisolated`) it runs on the host with the same settings and environment.
 *
 * The rule holds isolated or not: git never runs a program the repository names (the second reviewer's review: on the
 * host the fallback ran a clean filter). Every filter driver the repository's config names is switched off (an empty
 * clean, smudge and process command runs nothing; required=false keeps git from failing on it), and git does not look
 * inside a submodule's work tree (`diff.ignoreSubmodules=dirty`, and `--ignore-submodules=dirty` on every status, which
 * a repository's `submodule.<name>.ignore` cannot override: a submodule at another commit is still a change, its own
 * uncommitted changes are not counted), where a filter of the submodule's own config would run. Attributes are
 * still read, so line-ending rules count as before.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { agentEnv, BWRAP, bwrapArgs, nodeRuntime, runHide } from "./isolation.ts";

const SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false", "-c", "safe.directory=*", "-c", "diff.ignoreSubmodules=dirty"];

/**
 * git's output in `dir` (trimmed at the end); throws when git fails. `bwrap` is the sandbox program, run when it exists
 * (a test passes a missing path to take the host fallback).
 */
export function safeGit(dir: string, args: string[], hide: string[] = runHide(), bwrap: string = BWRAP): string {
	const root = resolve(dir);
	const env = agentEnv(process.env, { HOME: "/nonexistent-bench-git-home", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" });
	const run = (a: string[]): string => {
		const git = ["git", ...SAFE, "-C", root, ...a];
		if (!existsSync(bwrap)) return execFileSync(git[0], git.slice(1), { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
		const box = bwrapArgs({ rw: [], ro: [root, ...nodeRuntime()], hide, cwd: root, env, net: false });
		return execFileSync(bwrap, [...box, ...git], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
	};
	// `--ignore-submodules=dirty` on status's own command line: a repository's `submodule.<name>.ignore` (in .git/config
	// or a committed .gitmodules) overrides the config default above, but not the option (review of results-060).
	const a = args[0] === "status" ? ["status", "--ignore-submodules=dirty", ...args.slice(1)] : args;
	return run([...filtersOff(run), ...a]).trimEnd();
}

/**
 * `-c` options that switch off every filter driver the repository's config names (`filter.<driver>.*`, included files
 * too). Reading the config runs no program. A driver name `-c` cannot carry (an `=` or a line break in it) is refused.
 */
function filtersOff(run: (a: string[]) => string): string[] {
	let keys: string;
	try {
		keys = run(["config", "--name-only", "--get-regexp", "^filter\\."]);
	} catch (e) {
		if ((e as { status?: number }).status === 1) return []; // no filter.* key
		throw e;
	}
	const drivers = new Set(keys.split("\n").filter(Boolean).map((k) => k.slice("filter.".length, k.lastIndexOf("."))));
	return [...drivers].flatMap((d) => {
		if (/[=\n]/.test(d)) throw new Error(`refusing to run git: the repository's config names a filter driver git's -c cannot switch off (${JSON.stringify(d)})`);
		return ["-c", `filter.${d}.clean=`, "-c", `filter.${d}.smudge=`, "-c", `filter.${d}.process=`, "-c", `filter.${d}.required=false`];
	});
}

/** The checkout's uncommitted changes (tracked, and untracked apart); null when it is not a git checkout. */
export function checkoutChanges(dir: string, bwrap: string = BWRAP): { tracked: number; untracked: number } | null {
	try {
		const lines = safeGit(dir, ["status", "--porcelain", "--untracked-files=normal"], runHide(), bwrap).split("\n").filter(Boolean);
		return { tracked: lines.filter((l) => !l.startsWith("??")).length, untracked: lines.filter((l) => l.startsWith("??")).length };
	} catch {
		return null;
	}
}
