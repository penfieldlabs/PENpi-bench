/**
 * Agent builds made by the bench itself (review R5): each agent of a profile is built from a fresh clone of its pinned
 * commit, and the build's whole tree is hashed.
 *
 *   node src/cli.ts build --profile <file> --out <dir> [--source <name>=<git repo>]... [--commit <name>=<sha>]...
 *
 * A profile's agent says how it is built (`agents.<name>.build`): "pi-release" (upstream Pi at a release, by
 * scripts/build-pi.sh with that release's model data) or "git" (scripts/build-agent.sh from the repository given with
 * --source). The commit is the profile's pin; --commit names one only for a profile that is not paid and pins none (a
 * dry run). Each build goes to <out>/<name>-<commit 12>, a new folder, and its record to .git/bench-build.json inside it
 * (git ignores it): the commit, how it was built, and the sha256 of every file and link under the checkout,
 * node_modules, dist/ and (fixes-3, review minor) .git included, but for the files git rewrites on its own or that hold
 * the record itself (BUILD_VOLATILE).
 *
 * A paid run starts only from such builds: each agent's record names the pinned commit and its tree still hashes to
 * the recorded value (src/run.ts). Building something else and then checking the pinned commit out no longer passes.
 * The record lives in the build folder, so it cannot vouch for itself: the run keeps the hash it found at the start in
 * run.json, hashes each build again at the end, and the summary shows both (fixes-3, review minor); a change reads as
 * not gated.
 * The builds run npm ci and compile: run `build` under the heavy-step lock. Each runs inside bwrap (buildSandbox), so
 * its dependencies' install scripts reach nothing but the build's own folder and the network.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { agentEnv, BWRAP, bwrapArgs, checkIsolation, nodeRuntime } from "./isolation.ts";
import { safeGit } from "./safegit.ts";
import { nowIso, sha256, sha256File, writeJson } from "./util.ts";

export type AgentBuildSpec = { kind: "pi-release"; version: string } | { kind: "git" };

export interface BuildRecord {
	name: string;
	commit: string;
	build: AgentBuildSpec;
	/** The repository a "git" build was cloned from, as given. */
	source?: string;
	builtAt: string;
	script: string;
	scriptSha256: string;
	benchCommit?: string;
	node: string;
	/** version 2 (fixes-3): .git is in the hash; a record without it hashed the tree without .git. */
	tree: { sha256: string; files: number; version?: number };
}

export const BUILD_RECORD = join(".git", "bench-build.json");

/** The tree hash's version: 2 since fixes-3, .git included. */
export const BUILD_HASH_VERSION = 2;

/**
 * What the tree hash leaves out of .git: the record itself, and what git rewrites on its own when a checkout is only
 * looked at (`git status` refreshes the index), plus its logs and the last fetch's leftovers.
 */
export const BUILD_VOLATILE = [".git/bench-build.json", ".git/index", ".git/index.lock", ".git/logs", ".git/FETCH_HEAD", ".git/ORIG_HEAD"];

/**
 * The sha256 of a built checkout: every regular file's path, mode bit and sha256 and every symlink's path and target,
 * sorted, over the whole tree, .git included (but BUILD_VOLATILE). node_modules, dist/ and untracked or ignored files
 * are all in it.
 */
export function buildTreeSha256(root: string): { sha256: string; files: number } {
	const rows: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			const rel = relative(root, p).split(sep).join("/");
			if (BUILD_VOLATILE.includes(rel)) continue;
			const st = lstatSync(p);
			if (st.isSymbolicLink()) rows.push(`${rel}\0link\0${readlinkSync(p)}\n`);
			else if (st.isDirectory()) walk(p);
			else if (st.isFile()) rows.push(`${rel}\0${(st.mode & 0o111) !== 0 ? "x" : "-"}\0${sha256File(p)}\n`);
		}
	};
	walk(root);
	rows.sort();
	return { sha256: sha256(rows.join("")), files: rows.length };
}

export function readBuildRecord(root: string): BuildRecord | undefined {
	const f = join(root, BUILD_RECORD);
	return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as BuildRecord) : undefined;
}

/**
 * Review R5: whether an agent checkout is a bench build of `commit` that has not changed since. Returns the problems
 * (empty when it is) and the record with the tree hashed now.
 */
export function verifyBuild(root: string, commit: string | null): { problems: string[]; record?: BuildRecord; treeNow?: { sha256: string; files: number } } {
	const record = readBuildRecord(root);
	if (!record) return { problems: [`${root} was not built by the bench (no ${BUILD_RECORD}): build it with \`node src/cli.ts build\` (review R5)`] };
	if (record.tree.version !== BUILD_HASH_VERSION) return { record, problems: [`${root} was built by an earlier bench, whose tree hash leaves .git out: build it again with \`node src/cli.ts build\``] };
	const problems: string[] = [];
	if (commit && record.commit !== commit) problems.push(`${root} was built from ${record.commit}, the profile pins ${commit}`);
	const treeNow = buildTreeSha256(root);
	if (treeNow.sha256 !== record.tree.sha256) problems.push(`${root} changed since it was built (tree sha256 ${record.tree.sha256.slice(0, 12)} at build, ${treeNow.sha256.slice(0, 12)} now; ${record.tree.files} vs ${treeNow.files} files)`);
	return { problems, record, treeNow };
}

/**
 * Host variables a build keeps beside the allowlist (fixes-3, review minor: `build` failed behind a proxy): the proxy
 * settings and the certificate files git, curl, node and npm read. A certificate file under a tree units get empty is
 * bound read-only into the build's sandbox.
 */
export const BUILD_ENV_ALLOW = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"all_proxy",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"GIT_SSL_CAINFO",
	"CURL_CA_BUNDLE",
	"npm_config_cafile",
	"npm_config_proxy",
	"npm_config_https_proxy",
	"npm_config_registry",
	"NPM_CONFIG_CAFILE",
	"NPM_CONFIG_PROXY",
	"NPM_CONFIG_HTTPS_PROXY",
	"NPM_CONFIG_REGISTRY",
];
const CA_FILES = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO", "CURL_CA_BUNDLE", "npm_config_cafile", "NPM_CONFIG_CAFILE"];

/** A build's environment: the allowlist, the proxy and certificate variables, and a HOME and TMPDIR inside its sandbox. */
export function buildEnv(host: NodeJS.ProcessEnv): Record<string, string> {
	const kept = Object.fromEntries(BUILD_ENV_ALLOW.flatMap((k) => (host[k] ? [[k, host[k]!]] : [])));
	return agentEnv(host, { ...kept, HOME: "/tmp/bench-build-home", TMPDIR: "/tmp" });
}

/**
 * The bwrap arguments a build runs in (fixes-3, review minor: npm ci ran dependencies' install scripts with the host's
 * access): its own new folder read-write; the bench's scripts, the source repository and the certificate files
 * read-only; the bench checkout and the folder of builds (the other agents' builds) hidden, beside every tree units get
 * empty; the host network (git, curl and npm fetch).
 */
export function buildSandbox(a: { benchRoot: string; dir: string; source?: string; env: Record<string, string> }): string[] {
	const ca = CA_FILES.flatMap((k) => (a.env[k] && isAbsolute(a.env[k]) && existsSync(a.env[k]) ? [a.env[k]] : []));
	return bwrapArgs({ rw: [a.dir], ro: [join(a.benchRoot, "scripts"), ...(a.source ? [a.source] : []), ...ca, ...nodeRuntime()], hide: [a.benchRoot, dirname(a.dir)], cwd: a.dir, env: a.env });
}

/** Builds one agent into `dir` (which must not exist) and writes its record. */
export function buildAgent(a: { benchRoot: string; name: string; commit: string; build: AgentBuildSpec; source?: string; dir: string; benchCommit?: string }): BuildRecord {
	if (existsSync(a.dir)) throw new Error(`${a.dir} exists; builds go to new folders`);
	const script = a.build.kind === "pi-release" ? "scripts/build-pi.sh" : "scripts/build-agent.sh";
	const args = a.build.kind === "pi-release" ? [a.dir, a.build.version] : [a.dir, a.source ?? "", a.commit];
	if (a.build.kind === "git" && !a.source) throw new Error(`agent ${a.name}: a git build needs --source ${a.name}=<git repo>`);
	const iso = checkIsolation();
	if (iso.problems.length) throw new Error(`agent ${a.name}: a build runs its dependencies' install scripts inside bwrap, which is not available here:\n  - ${iso.problems.join("\n  - ")}`);
	// npm ci runs dependencies' install scripts: inside bwrap, with the allowlisted environment only (review R4).
	mkdirSync(a.dir, { recursive: true });
	const env = buildEnv(process.env);
	execFileSync(BWRAP, [...buildSandbox({ benchRoot: a.benchRoot, dir: a.dir, source: a.source, env }), "/bin/bash", join(a.benchRoot, script), ...args], { stdio: "inherit", env });
	const head = safeGit(a.dir, ["rev-parse", "HEAD"], [a.benchRoot, dirname(a.dir)]).trim();
	if (head !== a.commit) throw new Error(`agent ${a.name}: ${script} built ${head}, the profile pins ${a.commit}`);
	const record: BuildRecord = {
		name: a.name,
		commit: head,
		build: a.build,
		...(a.source ? { source: a.source } : {}),
		builtAt: nowIso(),
		script,
		scriptSha256: sha256File(join(a.benchRoot, script)),
		benchCommit: a.benchCommit,
		node: process.version,
		tree: { ...buildTreeSha256(a.dir), version: BUILD_HASH_VERSION },
	};
	writeJson(join(a.dir, BUILD_RECORD), record);
	return record;
}
