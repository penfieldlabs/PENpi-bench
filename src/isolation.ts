/**
 * Unit isolation (review finding B2): every unit's agent runs inside bubblewrap (`bwrap`), so it sees only what it
 * needs. The arguments are built here and nowhere else; run.json records the template, launch.json each unit's
 * full command line. docs/isolation.md describes the system setup (the package, and on Ubuntu 24.04 an AppArmor profile).
 *
 * What a unit sees:
 *   - the root filesystem read-only;
 *   - a private, empty /tmp, /var/tmp, /dev/shm (a fresh /dev) and /run/user;
 *   - /home hidden (a tmpfs), and the run folder, the folder holding it, the scratch folder, the bench checkout and
 *     the reference runs hidden too wherever they are (`unitHide`, review M2), so runs/, the task set's planted values,
 *     other units' repositories, other checkouts and other programs' files cannot be read;
 *   - read-write binds of its own repository, TMPDIR, HOME, agent folder, session folder and engine log only;
 *   - read-only binds of the agent build it runs and the files it loads (the engine file and its wrapper);
 *   - the run's key file, wherever it lies, replaced by an empty file (`hideFile`, fixes-4, review N1);
 *   - its own user namespace with every capability dropped and no nested user namespaces (`--unshare-user
 *     --disable-userns --cap-drop ALL`), its own IPC and PID namespaces, a new session, and --die-with-parent; the bench
 *     refuses to run as root, where bwrap would leave the unit its capabilities (fixes-3, review M1);
 *   - its own isolated network namespace (`--unshare-net`): Pi reaches the host billing proxy solely through a
 *     bind-mounted per-unit Unix domain socket bridged onto private loopback (`src/proxy-bridge.ts`), and bash commands
 *     run in an inner `--unshare-net` tool shell that cannot reach even that bridge;
 *   - (the session-file hole, 0.8.0) every bash command of the agent's in a sandbox of its own inside that one
 *     (`toolShellArgs`, through Pi's `shellPath` setting), where the session folder, the agent folder, the engine log
 *     and the bench's own unit files are empty, Pi's process is out of sight (a new PID namespace and /proc), the
 *     session variables are unset, and no user namespace can be made (`--disable-userns` moves there from the outer
 *     sandbox, which needs user namespaces to build it); Pi's in-process file tools are refused those paths by a bench
 *     extension (`toolGuardSource`). Pi itself still writes the session file, and the context tools still read it.
 *   - a cleared environment (`--clearenv`) with only the allowlisted variables set (review R4): no key, no host token.
 * Binds come after the tmpfs mounts, so a unit's own folders reappear inside the hidden ones.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { sha256 } from "./util.ts";

export const BWRAP = "/usr/bin/bwrap";
export const APPARMOR_PROFILE = "/etc/apparmor.d/bwrap";

/** Folders every unit gets as an empty tmpfs (before its own binds). */
export const HIDDEN = ["/tmp", "/var/tmp", "/run/user", "/home"];

export interface UnitMounts {
	/** Read-write folders and files of this unit (files must exist before the unit starts). */
	rw: string[];
	/** Read-only folders and files: the agent build and what it loads. */
	ro: string[];
	/** Explicit `[hostPath, sandboxPath]` read-write bind mounts (e.g. a short host Unix socket mapped into `agentDir`). */
	bindPairs?: Array<[string, string]>;
	/** Explicit `[hostPath, sandboxPath]` read-only bind mounts (e.g. masking a worktree `.git` file with `/dev/null`). */
	roBindPairs?: Array<[string, string]>;
	/** Optional per-unit host-backed directory bound at `/tmp` (replaces unreachable `--tmpfs /tmp` so the host can clear it between phases). */
	unitTmp?: string;
	/** Optional per-unit host-backed directory bound at `/var/tmp` (replaces unreachable `--tmpfs /var/tmp`). */
	unitVarTmp?: string;
	/** Optional per-unit host-backed directory bound at `/dev/shm` after `--dev /dev` (replaces ephemeral devtmpfs shm so the host can clear it between phases). */
	unitShm?: string;
	/** Further folders to hide (the run folder and the scratch folder, wherever they are). */
	hide: string[];
	/** The agent's working directory (its repository). */
	cwd: string;
	/** The whole environment inside the sandbox (review R4): bwrap clears the one it was started with and sets these. */
	env?: Record<string, string>;
	/** false: no network at all (`--unshare-net`), for the task checker's runs of the model's code (fixes-3, review B2). */
	net?: boolean;
	/** The agent's sandbox (the session-file hole): further user namespaces (any number) stay allowed in it so the tool
	 * shell can build its inner sandbox, which drops them. Only Pi and the tool shell's bwrap run there: Pi runs no
	 * model-written code itself, and every command the model runs is in the inner one. */
	nest?: boolean;
}

export interface IsolationInfo {
	mode: "bwrap" | "none";
	/** Why a run is unisolated (`--unisolated`, development only). */
	reason?: string;
	bwrap?: { path: string; version: string };
	apparmorProfile?: { path: string; sha256: string };
	/** The argument template, with the unit's own paths as placeholders. */
	template?: string[];
	/** The tool shell's inner sandbox (the session-file hole), the same way. */
	toolShell?: string[];
}

/**
 * Review R4: the host variables kept for anything that runs model-written code or third-party installs (the agent,
 * the task checker's runs of the model's module and tests, npm ci in a build). Everything else (the key,
 * SSH_AUTH_SOCK, cloud tokens, the bench's own variables) is left out; the caller then sets what it needs.
 */
export const ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "SHELL"];

/** The allowlisted host variables, then `set`. */
export function agentEnv(host: NodeJS.ProcessEnv, set: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const k of ENV_ALLOWLIST) if (host[k] !== undefined) env[k] = host[k]!;
	return { ...env, ...set };
}

/** Whether a folder lies in a tree every unit gets empty (HIDDEN), its real path followed through symlinks. */
export function hiddenFromUnits(dir: string): boolean {
	let at = dir;
	// The deepest existing ancestor's real path, then the rest of the path as given.
	let rest = "";
	while (!existsSync(at) && dirname(at) !== at) {
		rest = `/${basename(at)}${rest}`;
		at = dirname(at);
	}
	const real = `${realpathSync(at)}${rest}`;
	return HIDDEN.some((h) => real === h || real.startsWith(`${h}/`));
}

/**
 * What a unit's sandboxes hide besides HIDDEN, wherever they are (fixes-3, review M2): the run's own folder and the
 * folder holding it (earlier runs beside it), the scratch folder, the bench checkout (its task set holds every planted
 * value of every session) and the folder of the reference runs a version 4 decision reads (they hold the same values).
 * Parents come before the folders inside them.
 */
export function unitHide(p: { runDir: string; scratchRoot: string; benchRoot?: string; referenceRuns?: string }): string[] {
	const dirs = [dirname(p.runDir), p.runDir, p.scratchRoot, ...(p.benchRoot ? [p.benchRoot] : []), ...(p.referenceRuns ? [p.referenceRuns] : [])];
	return [...new Set(dirs.map((d) => resolve(d)))].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Files every sandbox replaces with an empty one, after all its binds (fixes-4, review N1): the run's key file, by its
 * real path, registered when the key is read (src/key.ts). Units and the checker run as the key's owner, so the file's
 * mode does not keep them out, and it may lie outside every hidden tree (/opt, /etc, a secrets mount).
 */
const hiddenFiles = new Set<string>();

/** Hides `file` (a real path) in every sandbox built from now on. */
export function hideFile(file: string): void {
	if (!isAbsolute(file)) throw new Error(`isolation: not an absolute path: ${file}`);
	hiddenFiles.add(file);
}

/**
 * Whether a hidden file would be in sight in this sandbox: it exists (one the operator removed since cannot be read,
 * and bwrap could not bind over it on the read-only root), and it lies outside every tmpfs, or inside a bind. A key
 * under /home stays out of the arguments (and so out of launch.json): the tmpfs already hides it.
 */
function fileInSight(file: string, m: UnitMounts): boolean {
	if (!existsSync(file)) return false;
	const real = (d: string) => (existsSync(d) ? realpathSync(d) : d);
	const under = (dirs: string[]) => dirs.some((d) => file === real(d) || file.startsWith(`${real(d)}/`));
	return !under([...HIDDEN, ...m.hide]) || under([...m.ro, ...m.rw]);
}

/**
 * The run's own hide list (`unitHide`), set once the run knows its folders, so git on the trees the bench does not
 * control (src/safegit.ts) hides what a unit's and the checker's sandboxes hide (fixes-4, review minor).
 */
const runTrees: string[] = [];

export function setRunHide(dirs: string[]): void {
	runTrees.splice(0, runTrees.length, ...dirs);
}

export function runHide(): string[] {
	return [...runTrees];
}

/** Relative ancestor paths inside `mountRoot` (e.g. `/tmp`) that bwrap uses as mountpoints for `paths` and must stay intact when clearing `mountRoot` from the host. */
export function protectedMountAncestors(mountRoot: string, paths: string[]): Set<string> {
	const prefix = mountRoot.endsWith("/") ? mountRoot : `${mountRoot}/`;
	const out = new Set<string>();
	for (const p of paths) {
		if (!p.startsWith(prefix)) continue;
		const rel = p.slice(prefix.length);
		const parts = rel.split("/").filter(Boolean);
		let cur = "";
		for (const part of parts) {
			cur = cur ? `${cur}/${part}` : part;
			out.add(cur);
		}
	}
	return out;
}

/**
 * Remove all files, symlinks, and non-protected subdirectories inside `dir` while leaving `dir` itself
 * (and any protected mountpoint ancestor directories in `preserve`) intact so active bwrap bind mounts stay live.
 */
export function clearDirContents(dir: string, preserve?: Set<string>): string[] {
	if (!existsSync(dir)) return [];
	const removed: string[] = [];
	const removeEntry = (full: string) => {
		try {
			rmSync(full, { recursive: true, force: true });
		} catch {
			try {
				chmodSync(full, 0o700);
				rmSync(full, { recursive: true, force: true });
			} catch {
				// best-effort cleanup
			}
		}
	};
	const walk = (curDir: string, relBase: string) => {
		let names: string[];
		try {
			names = readdirSync(curDir);
		} catch {
			return;
		}
		for (const name of names) {
			const rel = relBase ? `${relBase}/${name}` : name;
			const full = join(curDir, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(full);
			} catch {
				continue;
			}
			if (st.isDirectory() && preserve?.has(rel)) {
				walk(full, rel);
				continue;
			}
			removeEntry(full);
			removed.push(rel);
		}
	};
	walk(dir, "");
	return removed.sort();
}

/** The bwrap arguments for one unit, before the command. */
export function bwrapArgs(m: UnitMounts): string[] {
	for (const p of [
		...m.rw,
		...m.ro,
		...(m.bindPairs ?? []).flat(),
		...(m.roBindPairs ?? []).flat(),
		...(m.unitTmp ? [m.unitTmp] : []),
		...(m.unitVarTmp ? [m.unitVarTmp] : []),
		...(m.unitShm ? [m.unitShm] : []),
		...m.hide,
		m.cwd,
	])
		if (!isAbsolute(p) && !/^<[^>]+>$/.test(p)) throw new Error(`isolation: not an absolute path: ${p}`);
	const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
	if (m.unitShm) args.push("--bind", m.unitShm, "/dev/shm");
	for (const p of [...new Set([...HIDDEN, ...m.hide])]) {
		if (p === "/tmp" && m.unitTmp) args.push("--bind", m.unitTmp, "/tmp");
		else if (p === "/var/tmp" && m.unitVarTmp) args.push("--bind", m.unitVarTmp, "/var/tmp");
		else args.push("--tmpfs", p);
	}
	for (const p of m.ro) args.push("--ro-bind", p, p);
	// Re-apply m.hide entries that are strict subtrees under an m.ro prefix so a broad read-only bind can never
	// unhide a hidden subtree (while still allowing an explicit exact `ro` target such as safeGit's repo root).
	for (const h of new Set(m.hide)) {
		if (!m.ro.includes(h) && m.ro.some((r) => h.startsWith(`${r}/`))) args.push("--tmpfs", h);
	}
	for (const p of m.rw) args.push("--bind", p, p);
	for (const [src, dst] of m.bindPairs ?? []) args.push("--bind", src, dst);
	for (const [src, dst] of m.roBindPairs ?? []) args.push("--ro-bind", src, dst);
	for (const p of hiddenFiles) if (fileInSight(p, m)) args.push("--ro-bind", "/dev/null", p);
	if (m.env) {
		args.push("--clearenv");
		for (const [k, v] of Object.entries(m.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) args.push("--setenv", k, v);
	}
	if (m.net === false) args.push("--unshare-net");
	// Review M1: a user namespace of its own with every capability dropped and no further user namespaces, so nothing
	// inside can unmount the hiding or remount the root; review minor: its own System V IPC namespace too.
	args.push("--unshare-user", ...(m.nest ? [] : ["--disable-userns"]), "--cap-drop", "ALL", "--unshare-ipc");
	args.push("--unshare-pid", "--new-session", "--die-with-parent", "--chdir", m.cwd, "--");
	return args;
}

/** What the agent's tool commands may not see (the session-file hole): folders made empty, files replaced by an empty one. */
export interface ToolHiding {
	dirs: string[];
	files: string[];
	/** Variables Pi sets for its bash tool that name the session (PI_SESSION_FILE, PI_SESSION_ID) or other hidden paths. */
	unsetEnv: string[];
}

export const TOOL_UNSET_ENV = ["PI_SESSION_FILE", "PI_SESSION_ID", "PI_CODING_AGENT_DIR", "PENPI_ENGINE_LOG"];

/** The inner sandbox of every agent bash command (the session-file hole), before `--chdir <cwd> -- /bin/bash -c <command>`. It starts
 * from the agent sandbox's own view (`--bind / /`), so the unit's binds stay as they are and the hidden trees stay hidden. */
export function toolShellArgs(h: ToolHiding): string[] {
	for (const p of [...h.dirs, ...h.files]) if (!isAbsolute(p) && !/^<[^>]+>$/.test(p)) throw new Error(`isolation: not an absolute path: ${p}`);
	const args = ["--bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
	for (const d of h.dirs) args.push("--tmpfs", d);
	for (const f of h.files) args.push("--ro-bind", "/dev/null", f);
	for (const v of h.unsetEnv) args.push("--unsetenv", v);
	args.push("--unshare-net", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--unshare-ipc", "--unshare-pid", "--die-with-parent");
	return args;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The tool shell Pi is given as `shellPath` (the session-file hole): Pi runs `<it> -c <command>`, and it runs the command in the
 * inner sandbox, in the directory Pi started it in. */
export function toolShellSource(h: ToolHiding): string {
	return [
		"#!/bin/bash",
		"# The bench's tool shell (the session-file hole, src/isolation.ts): every bash command of the agent's, in a sandbox of its own.",
		'[ "$1" = "-c" ] || { echo "tool shell: expected -c <command>" >&2; exit 2; }',
		// bwrap itself is the inner sandbox's first process, so its own environment shows in /proc/1/environ: the
		// variables go before it starts (--unsetenv below only clears them for the command). Inherited descriptors
		// above 2 are closed, so no file the parent left open reaches the command; bash's own script descriptor (255)
		// is close-on-exec already.
		`unset ${h.unsetEnv.join(" ")}`,
		'for fd in $(ls /proc/$$/fd); do [ "$fd" -gt 2 ] && [ "$fd" != 255 ] && eval "exec $fd>&-"; done 2>/dev/null',
		`exec ${BWRAP} ${toolShellArgs(h).map(shq).join(" ")} --chdir "$(pwd)" -- /bin/bash -c "$2"`,
		"",
	].join("\n");
}

export const GUARD_REASON = "[bench isolation] refused: this path is outside what the agent's tools may use";

/** A Pi extension (the session-file hole) that refuses Pi's in-process file tools (read, write, edit, grep, find, ls and any other
 * tool with a path, all but bash and the context tools) a path in or above a hidden one, by its real path. */
export function toolGuardSource(blocked: string[]): string {
	const list = [...new Set([...blocked, "/proc"])];
	return `// The bench's tool guard (the session-file hole, src/isolation.ts). Generated per unit.
import { lstatSync, readlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
const BLOCKED = ${JSON.stringify(list)};
const REASON = ${JSON.stringify(GUARD_REASON)};
const within = (a, b) => a === b || a.startsWith(b === "/" ? "/" : b + "/");
function real(p) {
	let cur = resolve(p);
	for (let hops = 0; hops < 40; hops++) {
		const parts = cur.split("/").filter(Boolean);
		let prefix = "/";
		let expanded = false;
		for (let i = 0; i < parts.length; i++) {
			const next = join(prefix, parts[i]);
			if (BLOCKED.some((b) => within(next, b))) return null;
			let st;
			try {
				st = lstatSync(next);
			} catch (err) {
				if (err && err.code === "ENOENT") return join(prefix, ...parts.slice(i));
				return null;
			}
			if (st.isSymbolicLink()) {
				let target;
				try {
					target = readlinkSync(next);
				} catch {
					return null;
				}
				const resolved = isAbsolute(target) ? target : resolve(prefix, target);
				cur = join(resolved, ...parts.slice(i + 1));
				expanded = true;
				break;
			}
			prefix = next;
		}
		if (!expanded) return prefix;
	}
	return null;
}
const PATH_KEYS = new Set(["path", "paths", "file_path", "filePath", "file", "files", "dir", "directory", "cwd", "root", "target", "source", "dest", "destination"]);
function collectPaths(val, out, seen, inPathKey) {
	if (typeof val === "string") {
		if (inPathKey && val.length > 0) out.push(val);
		return;
	}
	if (!val || typeof val !== "object") return;
	if (seen.has(val)) return;
	seen.add(val);
	if (Array.isArray(val)) {
		for (const item of val) collectPaths(item, out, seen, inPathKey);
		return;
	}
	for (const [k, v] of Object.entries(val)) {
		collectPaths(v, out, seen, inPathKey || PATH_KEYS.has(k));
	}
}
export default function (pi) {
	pi.on("tool_call", (event, ctx) => {
		const name = String(event.toolName ?? "");
		if (name === "bash" || name.startsWith("context_")) return undefined;
		const input = event.input ?? {};
		const paths = [];
		collectPaths(input, paths, new WeakSet(), false);
		if (paths.length === 0 && (name === "grep" || name === "find" || name === "ls")) paths.push(".");
		const home = process.env.HOME ?? "";
		for (const p of paths) {
			const expanded = p === "~" ? home : p.startsWith("~/") ? home + p.slice(1) : p;
			const abs = real(isAbsolute(expanded) ? expanded : resolve(ctx?.cwd ?? process.cwd(), expanded));
			if (abs === null || BLOCKED.some((b) => within(abs, b) || within(b, abs))) return { block: true, reason: REASON };
		}
		return undefined;
	});
}
`;
}

/** The template recorded in run.json: what every unit gets, with its own paths named. */
export function bwrapTemplate(): string[] {
	return bwrapArgs({
		rw: ["<repo>", "<tmp>", "<home>", "<agent-dir>", "<sessions>", "<engine.log>"],
		ro: ["<agent build>", "<engine file>", "<engine wrapper>", "<tool shell>", "<tool guard>", "<proxy bridge>"],
		bindPairs: [["<host proxy socket>", "<agent-proxy-sock>"]],
		unitTmp: "<unit-tmp>",
		unitVarTmp: "<unit-var-tmp>",
		unitShm: "<unit-shm>",
		hide: ["<folder holding the run>", "<run dir>", "<scratch root>", "<bench checkout>", "<reference runs>"],
		cwd: "<repo>",
		env: { "<allowlisted variable>": "<value>" },
		net: false,
		nest: true,
	});
}

/** The inner template (the session-file hole), recorded in run.json beside the outer one. */
export function toolShellTemplate(): string[] {
	return toolShellArgs({ dirs: ["<sessions>", "<agent-dir>"], files: ["<engine.log>", "<tool shell>", "<tool guard>", "<proxy bridge>"], unsetEnv: TOOL_UNSET_ENV });
}

/**
 * Checks that the bench may isolate units here: not running as root, bwrap installed, and bwrap able to build the
 * sandboxes a run builds (fixes-3, review M4: the capability itself, not a file that enables it on one distribution).
 * It starts bwrap twice with a unit's arguments on scratch folders (read-write, read-only and hidden binds, the cleared
 * environment): once with the host network, as a unit's agent runs, and once without, as the task checker runs, each
 * running this node with an empty script, and (the session-file hole) once more as the agent's sandbox, building the tool shell's
 * inner one inside it, where a hidden folder must read as empty. Returns the problems (empty when isolation works) and what to record; an
 * AppArmor profile for bwrap is recorded when there is one.
 */
export function checkIsolation(uid: number = process.getuid?.() ?? -1): { problems: string[]; info: IsolationInfo } {
	const problems: string[] = [];
	const info: IsolationInfo = { mode: "bwrap", template: bwrapTemplate(), toolShell: toolShellTemplate() };
	// Review M1: as root, bwrap makes no user namespace and the unit keeps its capabilities: it can unmount the hidden
	// folders and remount / read-write. A run never starts as root.
	if (uid === 0) problems.push("the bench runs as root (uid 0): a unit could undo its sandbox; run it as an ordinary user (docs/isolation.md)");
	if (existsSync(APPARMOR_PROFILE)) info.apparmorProfile = { path: APPARMOR_PROFILE, sha256: sha256(readFileSync(APPARMOR_PROFILE)) };
	if (!existsSync(BWRAP)) {
		problems.push(`${BWRAP} is missing (install the bubblewrap package; docs/isolation.md)`);
		return { problems, info };
	}
	const scratch = mkdtempSync(join(tmpdir(), "bench-isolation-check-"));
	try {
		info.bwrap = { path: BWRAP, version: execFileSync(BWRAP, ["--version"], { encoding: "utf8" }).trim() };
		for (const d of ["rw", "ro", "hide"]) mkdirSync(join(scratch, d));
		for (const net of [true, false]) {
			const args = bwrapArgs({ rw: [join(scratch, "rw")], ro: [join(scratch, "ro"), ...nodeRuntime()], hide: [join(scratch, "hide")], cwd: join(scratch, "rw"), env: agentEnv(process.env, { HOME: join(scratch, "rw") }), net });
			try {
				execFileSync(BWRAP, [...args, process.execPath, "-e", ""], { stdio: ["ignore", "ignore", "pipe"], timeout: 30_000 });
			} catch (error) {
				const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim();
				problems.push(`bwrap cannot build a unit's sandbox${net ? "" : " without network (the task checker's)"}: ${stderr || (error as Error).message} (on Ubuntu 24.04 unprivileged user namespaces need an AppArmor profile for bwrap; docs/isolation.md)`);
				break;
			}
		}
		if (!problems.length) {
			mkdirSync(join(scratch, "rw", "secret"));
			writeFileSync(join(scratch, "rw", "secret", "s.jsonl"), "{}\n");
			const outer = bwrapArgs({ rw: [join(scratch, "rw")], ro: [...nodeRuntime()], hide: [join(scratch, "hide")], cwd: join(scratch, "rw"), env: agentEnv(process.env, { HOME: join(scratch, "rw") }), nest: true });
			const inner = toolShellArgs({ dirs: [join(scratch, "rw", "secret")], files: [], unsetEnv: TOOL_UNSET_ENV });
			try {
				const out = execFileSync(BWRAP, [...outer, BWRAP, ...inner, "--chdir", join(scratch, "rw"), "--", "/bin/bash", "-c", "ls -A secret | wc -l"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();
				if (out !== "0") problems.push(`the tool shell's inner sandbox does not hide a folder (it listed ${out} entries)`);
			} catch (error) {
				const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim();
				problems.push(`bwrap cannot build the tool shell's inner sandbox inside a unit's: ${stderr || (error as Error).message}`);
			}
		}
	} catch (error) {
		problems.push(`bwrap does not run: ${(error as Error).message}`);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	return { problems, info };
}

/**
 * The folder (or binary) holding this node's installation when it lies in a tree units get empty (e.g. a node under
 * /home via nvm), bound read-only into every sandbox so the unit and the checker can run it; none otherwise
 * (/usr/bin/node). Never binds a broad ancestor such as /home/<user>, /home/<user>/.local, /root, or /tmp over
 * `--tmpfs`: when `dirname(dirname(real))` is one of those, binds only the node binary itself.
 */
export function nodeRuntime(execPath = process.execPath): string[] {
	const real = realpathSync(execPath);
	if (!hiddenFromUnits(real)) return [];
	const prefix = dirname(dirname(real));
	const tooBroad =
		prefix === "/" ||
		prefix === "/home" ||
		prefix === "/root" ||
		prefix === "/tmp" ||
		prefix === "/var/tmp" ||
		prefix === "/run/user" ||
		/^\/run\/user\/[^/]+$/.test(prefix) ||
		/^\/(?:home|Users)\/[^/]+(?:\/\.local)?$/.test(prefix);
	return [tooBroad ? real : prefix];
}
