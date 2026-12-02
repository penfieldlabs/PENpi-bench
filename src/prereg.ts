/**
 * Pre-registration and input pins, checked before a run starts.
 *
 * A paid run starts only from a clean, committed checkout of this repository: the decision rules,
 * the profile, the arms and the harness itself are fixed in a commit before any result exists, and
 * run.json records that commit. Each agent checkout the run uses (the stock agent, and for the release gate the
 * candidate) must be at its pinned commit with no tracked file modified, and a file-mode engine must have the
 * pinned sha256, and the decision file (the frozen rules) must have the profile's pinned sha256.
 */
import { relative } from "node:path";
import { safeGit } from "./safegit.ts";

export interface GitState {
	commit: string;
	/** `git status --porcelain` lines (tracked changes, and untracked files unless excluded). */
	changes: string[];
}

/** git on a checkout, never with the host's access (src/safegit.ts: an agent build's .git/config can run programs). */
function git(dir: string, args: string[]): string {
	return safeGit(dir, args);
}

export function gitState(dir: string, untracked: boolean): GitState | undefined {
	try {
		const commit = git(dir, ["rev-parse", "HEAD"]);
		const status = git(dir, ["status", "--porcelain", untracked ? "--untracked-files=all" : "--untracked-files=no"]);
		// Files marked skip-worktree or assume-unchanged are hidden from git status; each counts as a change (review minor).
		const hidden = git(dir, ["ls-files", "-v"])
			.split("\n")
			.filter((l) => /^(S|[a-z]) /.test(l))
			.map((l) => `hidden from git status (${l[0] === "S" ? "skip-worktree" : "assume-unchanged"}): ${l.slice(2)}`);
		// A gitlink (a submodule) counts as a change (review of results-060): safeGit does not look inside a
		// submodule's work tree, so its own uncommitted changes would not show; a paid run refuses such a checkout.
		const links = git(dir, ["ls-files", "-s"])
			.split("\n")
			.filter((l) => l.startsWith("160000 "))
			.map((l) => `gitlink (submodule), not checked inside: ${l.slice(l.indexOf("\t") + 1)}`);
		return { commit, changes: [...(status ? status.split("\n") : []), ...hidden, ...links] };
	} catch {
		return undefined;
	}
}

export function isTracked(repo: string, path: string): boolean {
	try {
		git(repo, ["ls-files", "--error-unmatch", relative(repo, path)]);
		return true;
	} catch {
		return false;
	}
}

export interface PinCheck {
	ok: boolean;
	problems: string[];
	bench?: GitState;
	agents: Record<string, GitState | undefined>;
}

/**
 * Checks the pins and, for a paid run, pre-registration. `files` are the configs the run reads (they
 * must be tracked and unchanged). Problems are listed, never fixed.
 */
export function checkPins(a: {
	paid: boolean;
	benchRoot: string;
	files: string[];
	/** The agent builds the selected arms use: checkout and pinned commit. */
	agents: Array<{ name: string; root: string; commit: string | null }>;
	usesEngine: boolean;
	engineSha256: string | null;
	engineActualSha256?: string;
	tasksetSha256: string;
	tasksetActualSha256: string;
	/** The frozen decision rules: pinned and actual sha256 of the decision file. */
	decisionSha256?: string | null;
	decisionActualSha256?: string;
	/** A screen's criteria, when the profile pins them: pinned and actual sha256. */
	criteriaSha256?: string;
	criteriaActualSha256?: string;
}): PinCheck {
	const problems: string[] = [];
	if (a.tasksetActualSha256 !== a.tasksetSha256) problems.push(`task set sha256 ${a.tasksetActualSha256} differs from the pinned ${a.tasksetSha256}`);
	if (a.decisionSha256) {
		if (a.decisionActualSha256 !== a.decisionSha256) problems.push(`decision file sha256 ${a.decisionActualSha256 ?? "(no file)"} differs from the pinned ${a.decisionSha256}: the rules are frozen; a change needs a new pin, committed before the first pair`);
	} else if (a.paid) problems.push("the profile does not pin the decision rules (decisionSha256 is null)");
	if (a.criteriaSha256 && a.criteriaActualSha256 !== a.criteriaSha256) problems.push(`criteria file sha256 ${a.criteriaActualSha256 ?? "(no file)"} differs from the pinned ${a.criteriaSha256}: the criteria are written first; a change needs a new pin, committed before the first unit`);
	const agents: Record<string, GitState | undefined> = {};
	for (const ag of a.agents) {
		const st = gitState(ag.root, false);
		agents[ag.name] = st;
		if (ag.commit) {
			if (!st) problems.push(`agent ${ag.name}: ${ag.root} is not a git checkout; cannot check the pinned commit ${ag.commit}`);
			else {
				if (st.commit !== ag.commit) problems.push(`agent ${ag.name}: checkout is at ${st.commit}, the profile pins ${ag.commit}`);
				if (st.changes.length) problems.push(`agent ${ag.name}: checkout has ${st.changes.length} modified tracked file(s): ${st.changes.slice(0, 5).join("; ")}`);
			}
		} else if (a.paid) problems.push(`the profile does not pin agent ${ag.name}'s commit (agents.${ag.name}.commit is null)`);
	}
	if (a.usesEngine) {
		if (a.engineSha256) {
			if (a.engineActualSha256 !== a.engineSha256) problems.push(`engine sha256 ${a.engineActualSha256 ?? "(no file)"} differs from the pinned ${a.engineSha256}`);
		} else if (a.paid) problems.push("the profile does not pin the engine (engine.sha256 is null)");
	}
	const bench = gitState(a.benchRoot, true);
	if (a.paid) {
		if (!bench) problems.push("this repository is not a git checkout: a paid run needs a committed, clean checkout (pre-registration)");
		else {
			if (bench.changes.length) problems.push(`this repository has uncommitted changes (${bench.changes.slice(0, 5).join("; ")}${bench.changes.length > 5 ? "; ..." : ""}): commit the decision rules and configs before a paid run`);
			for (const f of a.files) if (!isTracked(a.benchRoot, f)) problems.push(`${relative(a.benchRoot, f)} is not committed`);
		}
	}
	return { ok: problems.length === 0, problems, bench, agents };
}
