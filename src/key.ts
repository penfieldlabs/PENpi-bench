/**
 * Where a run's API key comes from (fixes-3, review B2): never the harness's own environment.
 *
 * A process's environment stays readable in /proc/<pid>/environ for its whole life, whatever it later deletes from
 * process.env, so a key the harness was started with can be read by any process of the same user. The harness
 * therefore refuses to start when the key's variable, or any variable holding the key, is in its environment, and reads
 * the key at the start from:
 *   --key-file <file>  a regular file owned by this user, readable by nobody else (mode 0600 or stricter), holding the
 *                      key alone, or one line `NAME=value` (or `export NAME=value`, the value optionally quoted), so a
 *                      shell credentials file can be given as it is;
 *   --key-stdin        the key on standard input (one line).
 * The key is then held in memory only: the unit's proxy sets it upstream, and the billing lookups use it.
 *
 * The key file itself (fixes-4, review N1): units and the checker run as its owner, so its mode does not keep them out.
 * Its real path is hidden in every sandbox the harness then builds (src/isolation.ts hideFile), wherever it lies. A
 * symlink, or a file with a second hard link (a path the hiding would not cover), is refused, and the file read is
 * exactly the one checked: it is opened once without following a symlink, and checked and read through that handle.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, readlinkSync } from "node:fs";
import { hideFile } from "./isolation.ts";

export interface KeySource {
	file?: string;
	stdin?: boolean;
}

/** The key in a key file's text: the text alone, or the value of one `NAME=value` line. */
export function keyFromText(text: string): string {
	const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
	if (lines.length !== 1) throw new Error(`the key file must hold one line (the key, or NAME=value); it holds ${lines.length}`);
	const m = /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(.*)$/.exec(lines[0]);
	const value = (m ? m[1] : lines[0]).trim().replace(/^(["'])(.*)\1$/, "$2");
	if (!value) throw new Error("the key file holds no key");
	return value;
}

/**
 * Opens a key file and checks it through the open handle: a regular file (not a symlink) of this user, with one link,
 * that nobody else can read. Returns its text and real path, or why it may not be used.
 */
function openKeyFile(file: string, uid: number): { problem: string } | { text: string; real: string } {
	let fd: number;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return { problem: code === "ELOOP" ? `${file} is a symlink: give the file itself` : `${file}: ${(error as Error).message}` };
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return { problem: `${file} is not a regular file` };
		if (uid >= 0 && st.uid !== uid) return { problem: `${file} is owned by uid ${st.uid}, not this user (${uid})` };
		if ((st.mode & 0o077) !== 0) return { problem: `${file} is readable by others (mode ${(st.mode & 0o777).toString(8)}): chmod 600 it` };
		if (st.nlink !== 1) return { problem: `${file} has ${st.nlink} hard links: the sandboxes hide one path, so keep the key in a file with one` };
		return { text: readFileSync(fd, "utf8"), real: readlinkSync(`/proc/self/fd/${fd}`) };
	} finally {
		closeSync(fd);
	}
}

/** Why a key file may not be used (undefined: it may): a regular file of this user that nobody else can read. */
export function keyFileProblem(file: string, uid = process.getuid?.() ?? -1): string | undefined {
	const r = openKeyFile(file, uid);
	return "problem" in r ? r.problem : undefined;
}

/** Why the harness's environment may not hold this run's key (undefined: it does not). */
export function keyInEnvironment(keyEnv: string, env: NodeJS.ProcessEnv, key?: string): string | undefined {
	const names = Object.entries(env).flatMap(([k, v]) => (k === keyEnv && v ? [k] : key && v?.includes(key) ? [k] : []));
	if (!names.length) return undefined;
	return `the key is in the harness's environment (${[...new Set(names)].join(", ")}): any process of this user can read it from /proc/<pid>/environ for the harness's whole life (review B2). Unset it and give the key with --key-file <file, mode 0600> or --key-stdin`;
}

/** Reads the run's key from its source and checks the environment; throws with the reason when either is wrong. */
export function readKey(keyEnv: string, source: KeySource, env: NodeJS.ProcessEnv = process.env, stdin: () => string = () => readFileSync(0, "utf8")): string {
	const early = keyInEnvironment(keyEnv, env);
	if (early) throw new Error(early);
	if (!!source.file === !!source.stdin) throw new Error(`give the key (${keyEnv}) with exactly one of --key-file <file, mode 0600> and --key-stdin; the harness never reads it from its environment (review B2)`);
	let key: string;
	if (source.file) {
		const opened = openKeyFile(source.file, process.getuid?.() ?? -1);
		if ("problem" in opened) throw new Error(`--key-file: ${opened.problem}`);
		key = keyFromText(opened.text);
		// Review N1: from here on, every sandbox hides the file.
		hideFile(opened.real);
	} else key = keyFromText(stdin());
	const late = keyInEnvironment(keyEnv, env, key);
	if (late) throw new Error(late);
	return key;
}
