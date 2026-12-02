/**
 * The unit's evidence files, hashed out of the sandbox after each step (fixes-3, review minor).
 *
 * Rule A, the guard and NOISY BASELINE (b) read two files the agent's own process writes: the engine log and the
 * session file. Both are bound read-write into the sandbox (Pi writes them), so the model's shell could rewrite them
 * too. Both are append-only logs, so after each step the bench hashes what each file gained since the step before
 * (one segment per step: its byte range and sha256) and keeps that ledger outside the sandbox, in the unit's
 * events.jsonl and result.json. At the unit's end every recorded segment is read again: a file that shrank, or whose
 * earlier bytes changed, makes the unit invalid. What a step appends during that step is not covered (the agent could
 * add lines then); docs/isolation.md says so.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";

export interface EvidenceSegment {
	step: string;
	from: number;
	to: number;
	sha256: string;
}

function hashRange(path: string, from: number, to: number): string {
	const h = createHash("sha256");
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(1 << 20);
		for (let at = from; at < to; ) {
			const n = readSync(fd, buf, 0, Math.min(buf.length, to - at), at);
			if (n <= 0) break;
			h.update(buf.subarray(0, n));
			at += n;
		}
	} finally {
		closeSync(fd);
	}
	return h.digest("hex");
}

export class EvidenceLedger {
	readonly segments: Record<string, EvidenceSegment[]> = {};
	readonly problems: string[] = [];
	private paths: Record<string, string> = {};

	/** After `step`: each file's new bytes since the last record, as one segment (`files`: label to path). */
	note(step: string, files: Record<string, string | undefined>): EvidenceSegment[] {
		const added: EvidenceSegment[] = [];
		for (const [label, path] of Object.entries(files)) {
			if (!path || !existsSync(path)) continue;
			this.paths[label] ??= path;
			const list = (this.segments[label] ??= []);
			const last = list.at(-1)?.to ?? 0;
			const size = statSync(path).size;
			if (size < last) {
				this.problems.push(`${label} shrank during ${step} (${last} -> ${size} bytes)`);
				continue;
			}
			if (size === last) continue;
			const seg = { step, from: last, to: size, sha256: hashRange(path, last, size) };
			list.push(seg);
			added.push(seg);
		}
		return added;
	}

	/** Reads every recorded segment again; returns what changed (empty: every earlier byte is as recorded). */
	verify(): string[] {
		const out = [...this.problems];
		for (const [label, list] of Object.entries(this.segments)) {
			const path = this.paths[label];
			const size = existsSync(path) ? statSync(path).size : -1;
			const end = list.at(-1)?.to ?? 0;
			if (size < end) {
				out.push(`${label} is ${size < 0 ? "gone" : `${size} bytes`} at the end, ${end} were recorded`);
				continue;
			}
			const bad = list.find((s) => hashRange(path, s.from, s.to) !== s.sha256);
			if (bad) out.push(`${label}'s bytes ${bad.from} to ${bad.to}, recorded after ${bad.step}, changed later`);
		}
		return out;
	}
}
