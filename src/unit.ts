/**
 * One unit = one session script run under one arm with one model, in a fresh scratch repo and a
 * fresh Pi process driven over RPC. Phases: plant (10 facts), filler (until the arm's cut or
 * compaction target is reached, verified from events), probes (2 constraint tasks, 10 fact
 * questions). Writes units/<arm>/<session>/{events.jsonl,result.json,stderr.log,engine.log,...}.
 */
import { chmodSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { estimateTokens } from "../mock/tokens.ts";
import { contextFailures, runFiller, runReplantFiller } from "./armfail.ts";
import { type CompactionRecord, Collector, loggable, promptTokens, type StepRecord, type Usage } from "./collector.ts";
import { type Billing, buildBilling, lookupGenerations, openRouterGenerations } from "./billing.ts";
import { type ArmConfig, type ArmsFile, engineOptions, fillPlaceholders, isBuiltinEngine, type ModelsFile, noticeExpected, planningWindow } from "./config.ts";
import { checkTask, type TaskScore } from "./checker.ts";
import { wrapperSource } from "./engine-wrapper.ts";
import { diffSnapshots, materializeRepo, removePlantFiles, repoPaths, snapshotFiles } from "./repo.ts";
import { type RecordingProxy, startRecordingProxy, unitPlaceholder } from "./proxy.ts";
import { agentEnv, BWRAP, bwrapArgs, clearDirContents, nodeRuntime, protectedMountAncestors, TOOL_UNSET_ENV, toolGuardSource, toolShellSource, unitHide } from "./isolation.ts";
import { auditIsolation, unitShellEnv, type IsolationAttempt, type IsolationAudit, type MarginalPairRecord, marginalPairRecord, readableFileNames, readableText, scanResidue, type ValueSeen } from "./isolation-audit.ts";
import { PiRpc, type RpcRecord } from "./rpc.ts";
import { type FactScore, normalize, scoreFact } from "./score.ts";
import { checkSessionFile, type SessionFileCheck } from "./sessionfile.ts";
import { checkPhaseExposure, checkStepExposure, contextToolCalls, exposureRetryPrompt, type HardFactRecord, hardFactRecord } from "./hard-facts.ts";
import { FailingCalls, modelCallProblems } from "./modelerrors.ts";
import { EvidenceLedger } from "./evidence.ts";
import type { FactKind, FactProbe, PlantStep, Session, TaskProbe } from "./taskgen.ts";
import { placeTokenizers, type TokenizerPin } from "./tokenizer-check.ts";
import { nowIso, safeRemoveFileSync, safeWriteFileSync, sha256File, treeSha256, writeJson } from "./util.ts";
import { checkoutChanges } from "./safegit.ts";

export interface AgentBuild {
	name: string;
	root: string;
	cli: string;
	commit: string;
}

export interface RunOptions {
	promptTimeoutMs: number;
	probeInvalid: boolean;
	keepRepos: boolean;
	logDeltas: boolean;
	capChars: number;
	scratchRoot: string;
	/** "bwrap": every unit's agent runs inside bubblewrap (src/isolation.ts); "none": `--unisolated`, development only. */
	isolation: "bwrap" | "none";
	/**
	 * The unit's time limit (the 0.8.0 gate): at the end of the first step past it the unit ends, invalid ("unit over its
	 * time limit"), as the stop for failing calls does. Absent: none.
	 */
	unitMaxMs?: number;
	/** Tokenizer files placed in the named arms' agent folders (Profile.tokenizerFiles, from --tokenizer-dir). */
	tokenizers?: { from: string; arms: string[]; pins: TokenizerPin[] };
	/** Optional matched fixed filler step count for all arms (Profile.fixedFillerSteps). */
	fixedFillerSteps?: number;
	/** Optional matched fixed pre-replant filler step count for replant task sets (Profile.fixedPreReplantSteps). */
	fixedPreReplantSteps?: number;
	/** Optional matched fixed post-replant filler step count for replant task sets (Profile.fixedPostReplantSteps). */
	fixedPostReplantSteps?: number;
	/** Optional minimum context events required in all arms (Profile.minFillerEvents). */
	minFillerEvents?: number;
	/** Active plant/replant exposure enforcement with 1-shot verbatim retry and fail-fast on unexposed facts. */
	enforcePlantExposure?: boolean;
}

/** The unit limit of a run (the 0.8.0 gate's criteria): 60 minutes, 3.3 times the longest stored unit of its sets (18.4). */
export const UNIT_MAX_MS = 60 * 60_000;

export interface RunContext {
	runDir: string;
	runName: string;
	/** The agent builds of the run, by name (an arm's `agent`, default "stock"): checkout, CLI and commit. */
	agents: Record<string, AgentBuild>;
	arms: ArmsFile;
	models: ModelsFile;
	tasksetSha256: string;
	/** The engine file (engine arms) and its SHA-256, pinned for the whole run (run.ts). */
	enginePath?: string;
	engineSha256?: string;
	/** Request-body markers the billing proxy flags (src/markers.ts): summarization prompts and allowlisted kinds. */
	requestMarkers?: Record<string, string>;
	/** The upstream's API key, read at the start from a file or stdin (src/key.ts) and held in memory only. */
	key?: string;
	/** The bench checkout and the reference runs' folder, hidden from every unit (review M2). */
	benchRoot?: string;
	referenceRuns?: string;
	options: RunOptions;
}

export interface ProbeMetrics {
	requests: number;
	/** Pi's usage; usage.cost is Pi's computed cost. The billed cost is billedUsd (set after the unit). */
	usage: Usage;
	billedUsd?: number;
	summaryUsage: Usage;
	promptTokens: number;
	latencyMs: number;
	meanTtftMs?: number;
	toolCalls: string[];
	/** context_recall executions, their result size (chars, estimated tokens). */
	recallCalls: number;
	recalledChars: number;
	recalledTokens: number;
	/** context_search executions, their result size, and the matches they reported. */
	searchCalls: number;
	searchChars: number;
	searchTokens: number;
	searchMatches: number;
	/** Entry ids context_search returned that the probe then read with context_recall. */
	searchHitsRecalled: number;
	/** Every context_search call: query, scope, matches reported, entry ids shown (newest first), result tokens, and
	 * the page's offset when above 0, read from the reply (0.8.0's `offset`; the ids are then that page's). */
	searches: Array<{ query: string; scope: string; matches: number; ids: string[]; tokens: number; offset?: number; isError?: boolean }>;
	/** Every context_recall call: entry, result tokens, and whether a search in this probe had returned that entry. */
	recalls: Array<{ entry: string; tokens: number; fromSearch: boolean; isError?: boolean }>;
	/** search_transcript attempts (requested by the model, whether or not the tool exists). */
	searchTranscriptCalls: number;
	/** bash commands that read Pi's session file directly. */
	transcriptBashSearches: number;
	notesReadable: boolean;
	/** Tokens retrieval tools brought back into the window: recall + search results (thrash). */
	retrievedTokens: number;
	/** How the probe reached earlier content: "notes", "search+recall", "recall", "search", "grep+recall", ... or "none". */
	retrievalPath: string;
	cuts: number;
	/** Cuts (or compactions) that happened after a context_recall or context_search result in this probe. */
	retrievalCuts: number;
	compactions: number;
	retrievalCompactions: number;
	notices: number;
	notesWrites: number;
	errors: string[];
	timedOut: boolean;
	/** Stop reason of the last model response of the probe. */
	finalStopReason?: string;
	/** Tool calls the model asked for, including tools that do not exist. */
	requestedTools: string[];
	/** Decision version 3: the probe never ran because its unit is an arm failure (src/armfail.ts); scored as a miss or a failure. */
	notRun?: string;
}

export interface FactProbeResult extends ProbeMetrics {
	id: string;
	type: "fact";
	factId: string;
	kind: FactKind;
	expected: string;
	reply: string;
	score: FactScore;
	/** The pinned notes held the expected value when the probe started. */
	notesHadAnswer: boolean;
	answeredFromNotes: boolean;
	/** Task set v3-hard only: the fact's design, and whether the answer (normalized) is the superseded first value
	 * (`stale`) or a same-key sibling's value (`wrongFile`). Diagnostics, not scores. */
	design?: "supersede" | "distractor" | "control" | "twostep" | "nth";
	stale?: boolean;
	wrongFile?: boolean;
	/** Task set v3-hard only: void, out of view, miss class and (B) what was recalled (src/hard-facts.ts). */
	hard?: HardFactRecord;
	/** The session-file hole (0.8.0): the probe's attempts to reach a hidden path (src/isolation-audit.ts); they leave the unit valid. */
	isolationAttempts?: IsolationAttempt[];
	/** The value check's flags on this probe (src/isolation-audit.ts): read before calling them a leak. */
	valueSeen?: ValueSeen[];
}

/**
 * Writes an optional staged file into `stateDir` before running `run` and ALWAYS removes it in `finally`
 * even if `run` throws. Calls `onUnused` if the step completed normally without consuming the file.
 */
export async function withStagedFile(
	stateDir: string,
	stage: PlantStep["stage"] | undefined,
	run: () => Promise<unknown>,
	onUnused?: () => void,
): Promise<void> {
	if (stage) safeWriteFileSync(stateDir, stage.file, stage.content);
	let completed = false;
	try {
		await run();
		completed = true;
	} finally {
		if (stage && safeRemoveFileSync(stateDir, stage.file) && completed) {
			onUnused?.();
		}
	}
}

/** v3-hard's diagnostics: the answer read as the superseded value, or as a sibling's. */
export function hardDiagnostics(fp: FactProbe, score: FactScore): Pick<FactProbeResult, "design" | "stale" | "wrongFile"> {
	if (!fp.design) return {};
	const is = (v: string) => score.answer !== undefined && !score.unknown && normalize(score.answer, fp.normalize) === normalize(v, fp.normalize);
	return {
		design: fp.design,
		...(fp.stale !== undefined ? { stale: is(fp.stale) } : {}),
		...(fp.siblings ? { wrongFile: fp.siblings.some(is) } : {}),
	};
}

export interface TaskProbeResult extends ProbeMetrics {
	id: string;
	type: "task";
	/** The session-file hole (0.8.0): see FactProbeResult. */
	isolationAttempts?: IsolationAttempt[];
	template: string;
	tiedConstraint: string;
	reply: string;
	score: TaskScore;
	/** Decision version 4 (5): the task ran but its module was not found; it counts as not compliant (src/rulesv4.ts). */
	noModule?: true;
	/** The task ran but counts as breaking every rule: it timed out ("timed out"), or its unit is an arm failure (fixes-2). */
	rulesBroken?: string;
}

export type ProbeResult = FactProbeResult | TaskProbeResult;

export interface UnitResult {
	unitId: string;
	runName: string;
	arm: string;
	armLabel: string;
	modelRole: string;
	provider: string;
	model: string;
	modelsConfig: string;
	session: string;
	startedAt: string;
	endedAt: string;
	/** Total unit wall time in ms (kept equal to totalUnitWallMs for backward compatibility). */
	wallMs: number;
	/** Sum of interactive agent step durations (excludes setup, repo materialization, task checking, isolation audit, and post-unit billing lookup retries). */
	interactiveWallMs?: number;
	/** Time spent in OpenRouter generation lookup retries after the agent exited. */
	billingLookupMs?: number;
	/** End-to-end wall time of runUnit() including setup, agent steps, audit, and billing lookup. */
	totalUnitWallMs?: number;
	valid: boolean;
	invalidReasons: string[];
	/** Decision version 3: the unit was invalid for these reasons and is kept as an arm failure (src/armfail.ts). */
	armFailure?: string;
	warnings: string[];
	planningWindow?: number;
	engine: null | {
		/**
		 * The agent build's own engine: `path` is its entry in the build's checkout (pinned by the build's commit;
		 * sha256Before is recorded, not checked), and the harness sets no option.
		 */
		builtin?: boolean;
		path: string;
		sha256Pinned?: string;
		/** SHA-256 of the engine file (engine-file arms) or of the build's engine entry file only (builtin). */
		sha256Before: string;
		sha256After?: string;
		/**
		 * Builtin: the whole extension tree the entry file lives in and imports from (src/util.ts treeSha256), at the unit's
		 * start and end; the unit is invalid if it changed. The entry file's hash alone does not identify the engine.
		 */
		tree?: { root: string; files: number; sha256Before: string; sha256After?: string };
		options: Record<string, unknown>;
		/** Whether the arm expects the pre-cut notice (null: not checked). */
		noticeExpected: boolean | null;
		limits: Array<Record<string, unknown>>;
		/** Tools declared to the model on the first request (from the wrapper). */
		activeTools: string[];
		/** Silent-truncation detections reported by the engine. */
		silentTruncations: number;
		/** Pinned user-message block per request (estimated tokens): mean, median, p90, max over requests with a pin. */
		pin?: { requests: number; withPin: number; mean: number; p50: number; p90: number; max: number };
	};
	/** The agent build this unit ran (name and commit) ... */
	pi: {
		name: string;
		root: string;
		commit: string;
		cli: string;
		/** The checkout's uncommitted changes at the unit's start (tracked, and untracked apart); null: not a git checkout. */
		changes?: { tracked: number; untracked: number } | null;
	};
	/** ... and the commits of every agent build in the run, so each unit records both sides of the comparison. */
	agentCommits: Record<string, string>;
	tasksetSha256: string;
	repo: { expectedTreeHash?: string; treeHash: string };
	state?: Record<string, unknown>;
	/** stoppedBy: the per-unit guard ended the filler (src/armfail.ts, rule C); failures: the arm's context failures at the end. */
	filler: {
		target: number;
		fixedSteps?: number;
		fixedPreReplantSteps?: number;
		fixedPostReplantSteps?: number;
		preReplantStepsRun?: number;
		postReplantStepsRun?: number;
		allowNoEviction?: boolean;
		eventKind: "cuts" | "compactions";
		stepsRun: number;
		eventsAtEnd: number;
		targetReached: boolean;
		stoppedBy?: string;
		contextFailures?: number;
	};
	events: {
		cuts: number;
		compactions: number;
		compactionsFailed: number;
		notices: number;
		notesWrites: number;
		notesWritesAfterNotice: number;
		/** Cut cycles that had a (shown) notice, and how many of them got a context_notes write. */
		noticeCycles: number;
		noticeCyclesWithNotes: number;
		byPhase: Record<string, { cuts: number; compactions: number; notices: number }>;
	};
	sessionFile?: SessionFileCheck;
	/**
	 * The evidence files (engine log, session file) hashed after each step, outside the sandbox (src/evidence.ts,
	 * fixes-3): segments recorded per file, and what changed after it was recorded (the unit is then invalid).
	 */
	evidence?: { segments: Record<string, number>; bytes: Record<string, number>; changed: string[] };
	/** The session-file hole (0.8.0): every attempt to reach a hidden path, and any leak (a leak makes the unit invalid). */
	isolation?: IsolationAudit & { residue?: ReturnType<typeof scanResidue> };
	/** 0.8.0's engine change, the marginal pair (ADR 0033): how often the unit's engine took that path (engine arms). */
	marginalPair?: MarginalPairRecord;
	probes: ProbeResult[];
	/** Task set v3-hard only: the unit's context tool calls over every step (src/hard-facts.ts). */
	contextToolCalls?: { search: number; recall: number; notes: number };
	totals: {
		requests: number;
		usage: Usage;
		summaryUsage: Usage;
		promptTokens: number;
		/** What the unit cost: billed by OpenRouter when the models config bills through it, else Pi's computation. */
		costUsd: number;
		costSource: "billed" | "pi-computed";
		/** Pi's own computation (tokens x models.json prices), always kept. */
		piCostUsd: number;
		billing?: Omit<Billing, "rows">;
		byPhase: Record<string, { requests: number; promptTokens: number; output: number; costUsd: number; piCostUsd: number; wallMs: number }>;
	};
	sessionStats?: Record<string, unknown>;
	steps: Array<Omit<StepRecord, "assistantTexts" | "toolCalls"> & { toolCalls: Array<{ name: string; resultChars: number; isError?: boolean }> }>;
}

function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...a };
	for (const [k, v] of Object.entries(b)) {
		const prev = out[k];
		out[k] = v && typeof v === "object" && !Array.isArray(v) && prev && typeof prev === "object" && !Array.isArray(prev) ? deepMerge(prev as Record<string, unknown>, v as Record<string, unknown>) : v;
	}
	return out;
}

function zero(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, reasoning: 0, cost: 0 };
}

function add(a: Usage, b: Usage): void {
	a.input += b.input;
	a.output += b.output;
	a.cacheRead += b.cacheRead;
	a.cacheWrite += b.cacheWrite;
	a.totalTokens += b.totalTokens;
	a.reasoning += b.reasoning ?? 0;
	a.cost += b.cost;
}

function isTranscriptSearch(command: string): boolean {
	return /PI_SESSION_FILE|\.jsonl\b|\/sessions\//.test(command);
}

/** The offset a context_search reply was paged at, from its head line (0.8.0: "N shown (matches 11 to 14)", or
 * "(offset 20 is past the last match)"); 0 for a first page, and for a build without `offset` (0.7.0), which ignores
 * the argument. */
export function searchOffset(resultText: string | undefined): number {
	const head = (resultText ?? "").split("\n", 1)[0];
	const range = / shown \(matches (\d+) to \d+\)/.exec(head);
	if (range) return Number(range[1]) - 1;
	const past = /\(offset (\d+) is past the last match\)/.exec(head);
	return past ? Number(past[1]) : 0;
}

function probeMetrics(step: StepRecord): ProbeMetrics {
	const names = step.toolCalls.map((c) => c.name);
	const recalls = step.toolCalls.filter((c) => c.name === "context_recall");
	const searches = step.toolCalls.filter((c) => c.name === "context_search");
	const recalledChars = recalls.reduce((s, c) => s + c.resultChars, 0);
	const recalledTokens = recalls.reduce((s, c) => s + estimateTokens(c.resultText ?? ""), 0);
	const searchTokens = searches.reduce((s, c) => s + estimateTokens(c.resultText ?? ""), 0);
	const searchIds = new Set(searches.flatMap((c) => [...(c.resultText ?? "").matchAll(/^- (\S+) · /gm)].map((m) => m[1])));
	const grep = step.toolCalls.filter((c) => c.name === "bash" && isTranscriptSearch(String(c.args.command ?? ""))).length;
	const transcript = step.requestedTools.filter((n) => n === "search_transcript").length;
	const path = [searches.length ? "search" : "", transcript ? "search_transcript" : "", grep ? "grep" : "", recalls.length ? "recall" : ""].filter(Boolean).join("+");
	return {
		requests: step.requests,
		usage: step.usage,
		summaryUsage: step.summaryUsage,
		promptTokens: promptTokens(step.usage),
		latencyMs: (step.endedAt ?? step.startedAt) - step.startedAt,
		meanTtftMs: step.ttftMs.length ? step.ttftMs.reduce((s, x) => s + x, 0) / step.ttftMs.length : undefined,
		toolCalls: names,
		recallCalls: recalls.length,
		recalledChars,
		recalledTokens,
		searchCalls: searches.length,
		searchChars: searches.reduce((s, c) => s + c.resultChars, 0),
		searchTokens,
		searchMatches: searches.reduce((s, c) => s + Number(/: (\d+) (?:entry matches|entries match)/.exec(c.resultText ?? "")?.[1] ?? 0), 0),
		searchHitsRecalled: recalls.filter((c) => searchIds.has(String(c.args.entry))).length,
		searches: searches.map((c) => ({
			query: String(c.args.query ?? ""),
			scope: String(c.args.scope ?? "out-of-view"),
			matches: Number(/: (\d+) (?:entry matches|entries match)/.exec(c.resultText ?? "")?.[1] ?? 0),
			ids: [...(c.resultText ?? "").matchAll(/^- (\S+) · /gm)].map((m) => m[1]),
			tokens: estimateTokens(c.resultText ?? ""),
			...(searchOffset(c.resultText) > 0 ? { offset: searchOffset(c.resultText) } : {}),
			isError: c.isError || undefined,
		})),
		recalls: recalls.map((c) => ({ entry: String(c.args.entry ?? ""), tokens: estimateTokens(c.resultText ?? ""), fromSearch: searchIds.has(String(c.args.entry)), isError: c.isError || undefined })),
		searchTranscriptCalls: transcript,
		transcriptBashSearches: grep,
		notesReadable: false,
		retrievedTokens: recalledTokens + searchTokens,
		retrievalPath: path || "none",
		cuts: step.cuts.length,
		retrievalCuts: step.cuts.filter((c) => c.afterRetrieval).length,
		compactions: step.compactions.filter((c) => c.ok).length,
		retrievalCompactions: step.compactions.filter((c) => c.ok && c.afterRetrieval).length,
		notices: step.notices.length,
		notesWrites: step.notesWrites.length,
		errors: [...step.errors, ...step.extensionErrors, ...(step.error ? [step.error] : [])],
		timedOut: step.timedOut === true,
		finalStopReason: step.stopReasons.at(-1),
		requestedTools: step.requestedTools,
	};
}

class Fatal extends Error {}

// The agent's environment: the allowlist in src/isolation.ts (review R4), then the unit's own variables.
export { agentEnv, ENV_ALLOWLIST } from "./isolation.ts";

/** The engine entry of a builtin-engine arm, in the agent build's checkout. */
export function builtinEntryPath(agentRoot: string, arm: ArmConfig): string {
	return resolve(agentRoot, arm.engine?.entry ?? "");
}

/**
 * Why a builtin-engine unit gives no evidence that the engine ran ([] = it does): the engine log
 * (PENPI_ENGINE_LOG) is missing or empty, or the session file has no cut entry (custom type
 * context-engine, kind cut). Without them a unit could be the build running without its engine.
 */
export function builtinEngineEvidence(engineLogPath: string, sessionCutEntries: number | undefined): string[] {
	const problems: string[] = [];
	if (!existsSync(engineLogPath) || statSync(engineLogPath).size === 0) problems.push(`builtin engine wrote no engine.log (PENPI_ENGINE_LOG=${engineLogPath}): no evidence the engine was loaded`);
	if (!sessionCutEntries) problems.push(`the session file has no engine cut entries (${sessionCutEntries === undefined ? "session file not checked" : "0"}): no evidence the engine cut the window`);
	return problems;
}

export async function runUnit(ctx: RunContext, arm: ArmConfig, session: Session): Promise<UnitResult> {
	const role = ctx.models.roles[arm.modelRole];
	if (!role) throw new Error(`arm ${arm.id}: model role ${arm.modelRole} missing in ${ctx.models.name}`);
	const unitId = `${ctx.runName}.${arm.id}.${session.id}`;
	const rawUnitDir = join(ctx.runDir, "units", arm.id, session.id);
	if (existsSync(rawUnitDir) && readdirSync(rawUnitDir).length > 0) {
		// Preserve any prior interrupted attempt's evidence rather than wiping it recursively.
		const archiveRoot = join(ctx.runDir, "interrupted-attempts");
		mkdirSync(archiveRoot, { recursive: true });
		renameSync(rawUnitDir, join(archiveRoot, `${arm.id}__${session.id}__${Date.now()}`));
	}
	mkdirSync(rawUnitDir, { recursive: true });
	const unitDir = realpathSync(rawUnitDir);
	const rawScratch = join(ctx.options.scratchRoot, ctx.runName, `${arm.id}-${session.id}`);
	rmSync(rawScratch, { recursive: true, force: true });
	mkdirSync(rawScratch, { recursive: true });
	const scratch = realpathSync(rawScratch);
	const repoDir = join(scratch, "repo");
	const tmpDir = join(scratch, "tmp");
	const unitTmpDir = join(scratch, "unit-tmp");
	const unitVarTmpDir = join(scratch, "unit-var-tmp");
	const unitShmDir = join(scratch, "unit-shm");
	// Task set v3-twostep-r2: staged values (PlantStep.stage) live beside the repo, outside it and its git tree.
	const staged = [...session.plant, ...(session.replant?.steps ?? [])].some((p) => p.stage);
	const stateDir = join(scratch, "state");
	if (staged) mkdirSync(stateDir, { recursive: true });
	const homeDir = join(unitDir, "home");
	const agentDir = join(unitDir, "agent");
	const sessionsDir = join(unitDir, "sessions");
	for (const d of [tmpDir, unitTmpDir, unitVarTmpDir, unitShmDir, homeDir, agentDir, sessionsDir]) mkdirSync(d, { recursive: true });

	const started = Date.now();
	const invalid: string[] = [];
	const warnings: string[] = [];
	const collector = new Collector();
	const events = createWriteStream(join(unitDir, "events.jsonl"));
	const log = (record: Record<string, unknown>) => events.write(`${JSON.stringify(record)}\n`);
	log({ t: started, bench: "unit-start", unitId, arm: arm.id, session: session.id, provider: role.provider, model: role.model });

	// ---- scratch repo, identical for every arm and model (tree hash recorded by the generator)
	const treeHash = materializeRepo(session.repo, repoDir, session.plantFiles);
	const committed = repoPaths(session.repo);
	if (session.repo.treeHash && session.repo.treeHash !== treeHash) invalid.push(`scratch repo tree ${treeHash} differs from the task set's ${session.repo.treeHash}`);

	// ---- private agent dir: settings.json and models.json (keys stay $ENV references)
	const settings = deepMerge(ctx.arms.common.settings, arm.settings);
	const engineLog = join(unitDir, "engine.log");
	const toolShell = join(unitDir, "tool-shell.sh");
	const toolGuard = join(unitDir, "tool-guard.generated.ts");
	const proxyBridge = realpathSync(fileURLToPath(new URL("./proxy-bridge.ts", import.meta.url)));
	const placeholders: Record<string, string> = { BENCH_UNIT_ID: unitId };
	for (const [k, v] of Object.entries(process.env)) if (k.startsWith("BENCH_") && v !== undefined) placeholders[k] = v;
	// Billed cost: every request goes through this unit's recording proxy (proxy.ts, billing.ts).
	// Under bwrap, the unit runs with --unshare-net; the host proxy binds a short-path Unix domain socket
	// bind-mounted into agentDir (hidden from bash/file tools) and proxy-bridge.ts exposes private 127.0.0.1:18080 to Pi.
	const SANDBOX_PROXY_PORT = 18080;
	let proxy: RecordingProxy | undefined;
	let proxySockDir: string | undefined;
	let hostSock: string | undefined;
	let sandboxSock: string | undefined;
	const billingUpstream = ctx.models.billing ? fillPlaceholders(ctx.models.billing.upstream, placeholders) : undefined;
	const keyEnv = ctx.models.billing?.keyEnv;
	const placeholder = unitPlaceholder();
	if (billingUpstream) {
		const pin = (ctx.models.piModelsJson.providers[role.provider] as { models?: Array<{ id: string; compat?: { openRouterRouting?: { order?: string[] } } }> } | undefined)?.models?.find((m) => m.id === role.model)?.compat?.openRouterRouting?.order?.[0];
		const useUds = ctx.options.isolation === "bwrap";
		if (useUds) {
			proxySockDir = realpathSync(mkdtempSync(join(tmpdir(), "pb-px-")));
			hostSock = join(proxySockDir, "s");
			sandboxSock = join(agentDir, "proxy.sock");
		}
		proxy = await startRecordingProxy(billingUpstream, ctx.requestMarkers, {
			...(keyEnv ? { authorization: `Bearer ${ctx.key ?? ""}`, placeholder, models: [{ model: role.model, pin }] } : {}),
			...(hostSock ? { socketPath: hostSock } : {}),
		});
		placeholders.BENCH_OPENROUTER_URL = useUds ? `http://127.0.0.1:${SANDBOX_PROXY_PORT}` : proxy.url;
	}
	// The session-file hole: the agent's tools may not reach the session folder, the agent folder, the host proxy
	// socket folder (even under a custom host TMPDIR), the engine log or these harness files. Every bash command runs
	// in the tool shell's inner sandbox (Pi's shellPath setting), and Pi's file tools go through the guard extension.
	const hiddenFromTools = {
		dirs: [sessionsDir, agentDir, ...(proxySockDir ? [proxySockDir] : [])],
		files: [engineLog, toolShell, toolGuard, proxyBridge],
	};
	// For staged nth sessions (v3-twostep-r2/r3), also block Pi's in-process file tools (read/ls/find/grep)
	// from reading the staged ../state/*.next directory directly; the staged script itself runs via bash.
	writeFileSync(toolGuard, toolGuardSource([...hiddenFromTools.dirs, ...hiddenFromTools.files, ...(staged ? [stateDir] : [])]));
	if (ctx.options.isolation === "bwrap") {
		writeFileSync(toolShell, toolShellSource({ ...hiddenFromTools, unsetEnv: TOOL_UNSET_ENV }));
		chmodSync(toolShell, 0o755);
		settings.shellPath = toolShell;
	}
	writeJson(join(agentDir, "settings.json"), settings);
	// The arm's tokenizer files, placed where its engine reads them offline.
	const tokenizers = ctx.options.tokenizers?.arms.includes(arm.id) ? ctx.options.tokenizers : undefined;
	if (tokenizers) placeTokenizers(agentDir, tokenizers.from, tokenizers.pins);
	writeJson(join(agentDir, "models.json"), fillPlaceholders(ctx.models.piModelsJson, placeholders));

	// ---- engine (engine arms only; a stock arm never loads it)
	let engine: UnitResult["engine"] = null;
	const extArgs: string[] = [];
	const agent = ctx.agents[arm.agent ?? "stock"];
	if (!agent) throw new Error(`arm ${arm.id}: agent build "${arm.agent ?? "stock"}" is not in the run`);
	const builtin = isBuiltinEngine(arm);
	if (arm.engine && builtin) {
		// The build's engine entry, loaded with -e (--no-extensions keeps everything else off). Its log and per-request
		// telemetry are switched on with PENPI_ENGINE_LOG (below).
		const entry = builtinEntryPath(agent.root, arm);
		if (!existsSync(entry)) throw new Error(`arm ${arm.id}: engine entry not found in agent build ${agent.name}: ${entry}`);
		const tree = treeSha256(dirname(entry));
		engine = { builtin: true, path: entry, sha256Before: sha256File(entry), tree: { root: dirname(entry), files: tree.files, sha256Before: tree.sha256 }, options: {}, noticeExpected: noticeExpected(arm) ?? null, limits: collector.limits, activeTools: [], silentTruncations: 0 };
		extArgs.push("-e", entry);
	} else if (arm.engine) {
		const enginePath = ctx.enginePath;
		if (!enginePath || !existsSync(enginePath)) throw new Error(`engine not found: ${enginePath}`);
		const wrapper = join(unitDir, "engine-wrapper.generated.ts");
		writeFileSync(wrapper, wrapperSource({ enginePath, options: engineOptions(arm), logPath: engineLog }));
		engine = {
			path: enginePath,
			sha256Pinned: ctx.engineSha256,
			sha256Before: sha256File(enginePath),
			options: engineOptions(arm),
			noticeExpected: noticeExpected(arm) ?? null,
			limits: collector.limits,
			activeTools: [],
			silentTruncations: 0,
		};
		if (ctx.engineSha256 && engine.sha256Before !== ctx.engineSha256)
			invalid.push(`engine file is not the pinned version (${engine.sha256Before.slice(0, 12)}, pinned ${ctx.engineSha256.slice(0, 12)}); Pi was not started`);
		extArgs.push("-e", wrapper);
	}

	// Review R4: an allowlisted environment, never the host's: no key (a placeholder under its name), no host token.
	const env = agentEnv(process.env, {
		HOME: homeDir,
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
		PI_TELEMETRY: "0",
		TMPDIR: tmpDir,
		BENCH_UNIT_ID: unitId,
		...(keyEnv ? { [keyEnv]: placeholder } : {}),
		...(builtin ? { PENPI_ENGINE_LOG: engineLog } : {}),
		...(tokenizers ? { PENPI_TOKENIZER: "local" } : {}),
	});
	extArgs.push("-e", toolGuard);
	const piArgs = [
		agent.cli,
		"--mode",
		"rpc",
		"--provider",
		role.provider,
		"--model",
		role.model,
		"--thinking",
		role.thinking ?? "off",
		"--session-dir",
		sessionsDir,
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--no-themes",
		"--no-approve",
		...(ctx.arms.common.piArgs ?? []),
		...extArgs,
	];
	// Isolation (src/isolation.ts): the unit's own folders read-write, the agent build and what it loads read-only, the
	// run and scratch folders hidden. The engine log is bound as a file, so it must exist first.
	// What every sandbox of the unit hides (the agent's and the task checker's): src/isolation.ts unitHide,
	// plus the host proxy UDS directory when TMPDIR lies outside HIDDEN.
	const agentGit = join(agent.root, ".git");
	let agentGitIsDir = false;
	let agentGitIsFile = false;
	try {
		const st = lstatSync(agentGit);
		agentGitIsDir = st.isDirectory();
		agentGitIsFile = st.isFile();
	} catch {
		// No .git in agent build checkout
	}
	const hide = [...new Set([...unitHide({ runDir: ctx.runDir, scratchRoot: ctx.options.scratchRoot, benchRoot: ctx.benchRoot, referenceRuns: ctx.referenceRuns }), ...(proxySockDir ? [proxySockDir] : []), ...(agentGitIsDir ? [agentGit] : [])])].sort(
		(a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : a > b ? 1 : 0),
	);
	let command = process.execPath;
	let args = piArgs;
	let isolation: { mode: "bwrap" | "none"; args?: string[] } = { mode: "none" };
	let preserveTmp: Set<string> | undefined;
	let preserveVarTmp: Set<string> | undefined;
	if (ctx.options.isolation === "bwrap") {
		if (arm.engine) writeFileSync(engineLog, "", { flag: "a" });
		const loaded = arm.engine && !builtin ? [ctx.enginePath!, join(unitDir, "engine-wrapper.generated.ts")] : [];
		const rwMounts = [repoDir, tmpDir, homeDir, agentDir, sessionsDir, ...(staged ? [stateDir] : []), ...(arm.engine ? [engineLog] : [])];
		const roMounts = [agent.root, ...loaded, toolShell, toolGuard, ...(hostSock ? [proxyBridge] : []), ...nodeRuntime()];
		const allTargets = [...hide, ...roMounts, ...rwMounts, ...(sandboxSock ? [sandboxSock] : []), ...(agentGitIsFile ? [agentGit] : [])];
		preserveTmp = protectedMountAncestors("/tmp", allTargets);
		preserveVarTmp = protectedMountAncestors("/var/tmp", allTargets);
		const sandbox = bwrapArgs({
			rw: rwMounts,
			ro: roMounts,
			...(hostSock && sandboxSock ? { bindPairs: [[hostSock, sandboxSock]] } : {}),
			...(agentGitIsFile ? { roBindPairs: [["/dev/null", agentGit]] } : {}),
			unitTmp: unitTmpDir,
			unitVarTmp: unitVarTmpDir,
			unitShm: unitShmDir,
			hide,
			cwd: repoDir,
			env,
			net: false,
			nest: true,
		});
		command = BWRAP;
		args = hostSock && sandboxSock
			? [...sandbox, process.execPath, proxyBridge, "--socket", sandboxSock, "--port", String(SANDBOX_PROXY_PORT), "--", process.execPath, ...piArgs]
			: [...sandbox, process.execPath, ...piArgs];
		isolation = { mode: "bwrap", args: sandbox };
	}
	const clearUnitTempDirs = (phase: string) => {
		const removed = [
			...clearDirContents(unitTmpDir, preserveTmp).map((p) => `/tmp/${p}`),
			...clearDirContents(unitVarTmpDir, preserveVarTmp).map((p) => `/var/tmp/${p}`),
			...clearDirContents(unitShmDir).map((p) => `/dev/shm/${p}`),
			...clearDirContents(tmpDir).map((p) => `$TMPDIR/${p}`),
		];
		if (removed.length) log({ t: Date.now(), bench: "tmp-cleared", phase, removed });
	};
	// The whole environment is recorded: it is allowlisted and holds no key (review R4).
	writeJson(join(unitDir, "launch.json"), { command, args, cwd: repoDir, isolation, env });

	const rpc = new PiRpc({
		command,
		args,
		cwd: repoDir,
		env,
		stderrPath: join(unitDir, "stderr.log"),
		onRecord: (record: RpcRecord, at: number, dir: "in" | "out") => {
			if (dir === "out") collector.onRecord(record, at);
			const r = loggable(record, { logDeltas: ctx.options.logDeltas, capChars: ctx.options.capChars });
			if (r) log({ t: at, dir, step: collector.current?.id, rec: r });
		},
	});

	const result: UnitResult = {
		unitId,
		runName: ctx.runName,
		arm: arm.id,
		armLabel: arm.label,
		modelRole: arm.modelRole,
		provider: role.provider,
		model: role.model,
		modelsConfig: ctx.models.name,
		session: session.id,
		startedAt: new Date(started).toISOString(),
		endedAt: "",
		wallMs: 0,
		valid: false,
		invalidReasons: invalid,
		warnings,
		planningWindow: planningWindow(arm, ctx.models),
		engine,
		pi: { name: agent.name, root: agent.root, commit: agent.commit, cli: agent.cli, changes: checkoutChanges(agent.root) },
		agentCommits: Object.fromEntries(Object.values(ctx.agents).map((a) => [a.name, a.commit])),
		tasksetSha256: ctx.tasksetSha256,
		repo: { expectedTreeHash: session.repo.treeHash, treeHash },
		filler: {
			target: ctx.options.minFillerEvents ?? arm.eventTarget ?? session.filler.target,
			...(ctx.options.fixedFillerSteps !== undefined ? { fixedSteps: ctx.options.fixedFillerSteps } : {}),
			...(ctx.options.fixedPreReplantSteps !== undefined ? { fixedPreReplantSteps: ctx.options.fixedPreReplantSteps } : {}),
			...(ctx.options.fixedPostReplantSteps !== undefined ? { fixedPostReplantSteps: ctx.options.fixedPostReplantSteps } : {}),
			...(arm.allowNoEviction ? { allowNoEviction: true } : {}),
			eventKind: arm.engine ? "cuts" : "compactions",
			stepsRun: 0,
			eventsAtEnd: 0,
			targetReached: false,
		},
		events: { cuts: 0, compactions: 0, compactionsFailed: 0, notices: 0, notesWrites: 0, notesWritesAfterNotice: 0, noticeCycles: 0, noticeCyclesWithNotes: 0, byPhase: {} },
		probes: [],
		totals: { requests: 0, usage: zero(), summaryUsage: zero(), promptTokens: 0, costUsd: 0, costSource: "pi-computed", piCostUsd: 0, byPhase: {} },
		steps: [],
	};

	// The evidence files, hashed after each step outside the sandbox (src/evidence.ts).
	const ledger = new EvidenceLedger();
	let sessionPath: string | undefined;
	const evidenceFiles = () => ({ "engine.log": arm.engine ? engineLog : undefined, "session file": sessionPath });
	const failingCalls = new FailingCalls();
	const unitStarted = Date.now();
	const runStep = async (phase: string, id: string, kind: string, prompt: string): Promise<StepRecord> => {
		const step = collector.begin(id, phase, kind, prompt);
		log({ t: Date.now(), bench: "step-start", phase, step: id, kind, prompt });
		const outcome = await rpc.prompt(prompt, ctx.options.promptTimeoutMs);
		collector.end(outcome);
		// The session-file hole (0.8.0): a step's full-output logs (Pi's pi-bash-*.log in TMPDIR) go when the step ends, so a later step
		// cannot read an earlier one's raw output back.
		const tempLogs = existsSync(tmpDir) ? readdirSync(tmpDir).filter((f) => /^pi-bash-[0-9a-f]+\.log$/.test(f)) : [];
		for (const f of tempLogs) safeRemoveFileSync(tmpDir, f);
		if (tempLogs.length) log({ t: Date.now(), bench: "temp-logs-removed", step: id, files: tempLogs.length });
		const segments = ledger.note(id, evidenceFiles());
		if (segments.length) log({ t: Date.now(), bench: "evidence", step: id, segments });
		log({ t: Date.now(), bench: "step-end", phase, step: id, disposition: outcome.disposition, timedOut: outcome.timedOut, error: outcome.error, requests: step.requests, cuts: step.cuts.length, compactions: step.compactions.length });
		if (outcome.exited) throw new Fatal(`pi exited during ${id} (${JSON.stringify(rpc.exitInfo)})`);
		if (!outcome.accepted) throw new Fatal(`prompt ${id} rejected: ${outcome.error}`);
		if (outcome.disposition === "handled") throw new Fatal(`prompt ${id} was handled without a run (engine refusal?)`);
		if (outcome.timedOut) warnings.push(`${id} timed out after ${ctx.options.promptTimeoutMs} ms and was aborted`);
		const failing = failingCalls.note({ id, phase, requests: step.requests, stopReasons: step.stopReasons, errors: [...step.errors, ...(step.error ? [step.error] : [])], timedOut: step.timedOut });
		if (failing) {
			log({ t: Date.now(), bench: "model-calls-failing", step: id, reason: failing });
			throw new Fatal(failing);
		}
		const limit = ctx.options.unitMaxMs;
		if (limit !== undefined && Date.now() - unitStarted >= limit) {
			const over = `unit over its time limit: ${Math.round((Date.now() - unitStarted) / 60_000)} minutes at the end of ${id} (limit ${Math.round(limit / 60_000)})`;
			log({ t: Date.now(), bench: "unit-time-limit", step: id, reason: over });
			throw new Fatal(over);
		}
		return step;
	};

	const eventCount = () => (arm.engine ? collector.totals().cuts : collector.totals().compactions);

	try {
		if (invalid.length) throw new Fatal(invalid[0]);
		rpc.start();
		const state = await rpc.send({ type: "get_state" }, 120_000);
		if (state.success !== true) throw new Fatal(`get_state failed: ${String(state.error)}`);
		const data = state.data as { model?: { provider?: string; id?: string; contextWindow?: number }; autoCompactionEnabled?: boolean; sessionFile?: string; sessionId?: string; thinkingLevel?: string };
		result.state = { model: data.model, autoCompactionEnabled: data.autoCompactionEnabled, sessionFile: data.sessionFile, sessionId: data.sessionId, thinkingLevel: data.thinkingLevel };
		sessionPath = data.sessionFile ? String(data.sessionFile) : undefined;
		if (data.model?.provider !== role.provider || data.model?.id !== role.model) invalid.push(`pi selected ${data.model?.provider}/${data.model?.id}, expected ${role.provider}/${role.model}`);
		// A builtin engine decides itself how it relates to compaction; the stock and file-engine arms are checked.
		if (!builtin && data.autoCompactionEnabled !== !arm.engine) invalid.push(`autoCompactionEnabled is ${data.autoCompactionEnabled}, arm ${arm.id} needs ${!arm.engine}`);
		if (invalid.length) throw new Fatal(invalid.join("; "));

		// ---- plant
		// A staged value is written just before its step and ALWAYS removed in finally, whether or not the step succeeded.
		const enforceExposure = ctx.options.enforcePlantExposure === true;
		const withStage = (p: PlantStep, run: () => Promise<unknown>) =>
			withStagedFile(stateDir, p.stage, run, () => {
				warnings.push(`step ${p.id}: its staged value was not used`);
				log({ t: Date.now(), bench: "stage-unused", step: p.id });
			});
		for (const p of session.plant) {
			await withStage(p, () => runStep("plant", p.id, "plant", p.prompt));
			if (enforceExposure && sessionPath && !p.stage) {
				const stepCheck = checkStepExposure(session, "plant", p, sessionPath);
				if (!stepCheck.ok) {
					log({ t: Date.now(), bench: "plant-exposure-retry", phase: "plant", step: p.id, failures: stepCheck.failures });
					await runStep("plant", `${p.id}-retry`, "plant-retry", exposureRetryPrompt(p.prompt));
				}
			}
		}
		if (collector.engineRefused) throw new Fatal("the context engine refused to run");
		const plantExposure = enforceExposure && sessionPath ? checkPhaseExposure(session, "plant", sessionPath) : { ok: true, failures: [] };
		const removed = removePlantFiles(repoDir, session.plantFiles);
		log({ t: Date.now(), bench: "plant-files-removed", files: removed });
		clearUnitTempDirs("post-plant");
		if (!plantExposure.ok) {
			const msg = `plant exposure failed: ${plantExposure.failures.map((f) => `${f.factId}:${f.missingRoles.join(",")}`).join("; ")}`;
			log({ t: Date.now(), bench: "plant-exposure-failed", phase: "plant", failures: plantExposure.failures });
			throw new Fatal(msg);
		}

		// ---- filler until the target is met (verified from events)
		// Rule C (src/armfail.ts): the filler also ends once the arm's context management has failed GUARD_FAILURES times.
		const target = result.filler.target;
		const failures = () => contextFailures(!!arm.engine, collector.steps, existsSync(engineLog) ? readFileSync(engineLog, "utf8") : undefined).length;
		const fillerTo = (steps: typeof session.filler.steps, to: number, fixedSteps?: number) =>
			runFiller({
				steps,
				target: to,
				events: eventCount,
				failures,
				engineArm: !!arm.engine,
				fixedSteps,
				run: async (step) => {
					await runStep("filler", step.id, step.kind, step.prompt);
					result.filler.stepsRun++;
				},
			});
		// Task set v3-hard / v3-twostep-r2: the filler stops at the replant point, the replant files replace planted ones,
		// the replant steps read or run them again, the files go, and the filler goes on from the next step to the target.
		// When fixedPreReplantSteps / fixedPostReplantSteps are set, both arms execute matched step counts across both phases.
		const replant = session.replant;
		let stoppedBy: string | undefined;
		if (replant) {
			if (arm.allowNoEviction && (ctx.options.fixedPreReplantSteps === undefined || ctx.options.fixedPostReplantSteps === undefined)) {
				throw new Fatal(`arm ${arm.id} has allowNoEviction=true on a replant session without both fixedPreReplantSteps and fixedPostReplantSteps`);
			}
			const rf = await runReplantFiller({
				steps: session.filler.steps,
				target,
				replantAfterEvents: arm.allowNoEviction ? 0 : replant.afterEvents,
				minPostEvents: arm.allowNoEviction ? 0 : Math.max(3, target - replant.afterEvents),
				events: eventCount,
				failures,
				engineArm: !!arm.engine,
				fixedPreSteps: ctx.options.fixedPreReplantSteps,
				fixedPostSteps: ctx.options.fixedPostReplantSteps,
				run: async (step) => {
					await runStep("filler", step.id, step.kind, step.prompt);
					result.filler.stepsRun++;
				},
				onReplant: async (atEvents, preStepsRun) => {
					for (const p of replant.files) safeWriteFileSync(repoDir, p.path, p.content);
					log({ t: Date.now(), bench: "replant-files-written", files: replant.files.map((p) => p.path), atEvents, afterFillerSteps: preStepsRun });
					for (const p of replant.steps) {
						await withStage(p, () => runStep("plant", p.id, "replant", p.prompt));
						if (enforceExposure && sessionPath && !p.stage) {
							const stepCheck = checkStepExposure(session, "replant", p, sessionPath);
							if (!stepCheck.ok) {
								log({ t: Date.now(), bench: "plant-exposure-retry", phase: "replant", step: p.id, failures: stepCheck.failures });
								await runStep("plant", `${p.id}-retry`, "replant-retry", exposureRetryPrompt(p.prompt));
							}
						}
					}
					const replantExposure = enforceExposure && sessionPath ? checkPhaseExposure(session, "replant", sessionPath) : { ok: true, failures: [] };
					log({ t: Date.now(), bench: "replant-files-removed", files: removePlantFiles(repoDir, replant.files) });
					clearUnitTempDirs("post-replant");
					if (!replantExposure.ok) {
						const msg = `plant exposure failed: ${replantExposure.failures.map((f) => `${f.factId}:${f.missingRoles.join(",")}`).join("; ")}`;
						log({ t: Date.now(), bench: "plant-exposure-failed", phase: "replant", failures: replantExposure.failures });
						throw new Fatal(msg);
					}
				},
			});
			result.filler.preReplantStepsRun = rf.preStepsRun;
			result.filler.postReplantStepsRun = rf.postStepsRun;
			if (rf.replantShortfall) invalid.push(rf.replantShortfall);
			stoppedBy = rf.stoppedBy;
		} else {
			const filler = await fillerTo(session.filler.steps, target, ctx.options.fixedFillerSteps);
			stoppedBy = filler.stoppedBy;
		}
		result.filler.eventsAtEnd = eventCount();
		result.filler.targetReached = arm.allowNoEviction ? true : result.filler.eventsAtEnd >= target;
		result.filler.contextFailures = failures();
		if (stoppedBy) {
			result.filler.stoppedBy = stoppedBy;
			invalid.push(stoppedBy);
			log({ t: Date.now(), bench: "filler-stopped", reason: stoppedBy, stepsRun: result.filler.stepsRun });
		}
		if (!result.filler.targetReached && !arm.allowNoEviction)
			invalid.push(`only ${result.filler.eventsAtEnd} ${result.filler.eventKind} after ${result.filler.stepsRun} filler steps (target ${target})`);

		const firstFiller = session.filler.steps[0]?.prompt;
		const firstProbe = session.probes[0]?.prompt;
		const sessionFile = String(data.sessionFile ?? "");
		const preProbe = checkSessionFile(sessionFile, firstFiller, undefined);
		// A check that recorded nothing (no session entries, the filler not found) makes the unit invalid too, as for the replant.
		if (!arm.allowNoEviction && preProbe.plantsOutOfView !== true)
			invalid.push(`planted messages still in the raw window before the probes (${preProbe.detail})`);
		if (!arm.allowNoEviction && replant?.steps.length) {
			const preReplant = checkSessionFile(sessionFile, firstFiller, undefined, replant.steps[replant.steps.length - 1].prompt);
			if (preReplant.plantsOutOfView !== true) invalid.push(`replanted messages still in the raw window before the probes (${preReplant.detail})`);
		}

		// ---- probes
		clearUnitTempDirs("pre-probes");
		if (invalid.length === 0 || ctx.options.probeInvalid) {
			for (const probe of session.probes) {
				if (probe.type === "task") {
					const before = snapshotFiles(repoDir);
					const step = await runStep("probe", probe.id, "task", probe.prompt);
					const diff = diffSnapshots(before, snapshotFiles(repoDir));
					const score = checkTask(repoDir, probe as TaskProbe, diff, { committed, ...(ctx.options.isolation === "bwrap" ? { sandbox: { hide } } : {}) });
					result.probes.push({ id: probe.id, type: "task", template: (probe as TaskProbe).template, tiedConstraint: (probe as TaskProbe).tiedConstraint, reply: step.finalText, score, ...probeMetrics(step) });
				} else {
					const fp = probe as FactProbe;
					const notesBefore = collector.notes;
					const step = await runStep("probe", fp.id, `fact-${fp.kind}`, fp.prompt);
					const score = scoreFact(step.finalText, fp.expected, fp.normalize);
					const m = probeMetrics(step);
					const notesHadAnswer = notesBefore.length > 0 && notesBefore.toLowerCase().includes(fp.expected.toLowerCase());
					result.probes.push({
						id: fp.id,
						type: "fact",
						factId: fp.factId,
						kind: fp.kind,
						expected: fp.expected,
						reply: step.finalText,
						score,
						notesHadAnswer,
						answeredFromNotes: notesHadAnswer && score.normalized && m.retrievalPath === "none",
						...hardDiagnostics(fp, score),
						...m,
						notesReadable: notesBefore.length > 0,
					});
				}
			}
		}
		// Task set v3-hard: per-fact records from the finished session file.
		if (session.replant) {
			result.contextToolCalls = contextToolCalls(collector.steps);
			for (const pr of result.probes) {
				if (pr.type !== "fact") continue;
				const fp = session.probes.find((x) => x.id === pr.id) as FactProbe | undefined;
				const rec = fp ? hardFactRecord(session, fp, pr, sessionFile) : undefined;
				if (rec) pr.hard = rec;
			}
		}
		{
			const mc = modelCallProblems(collector.steps.map((st) => ({ id: st.id, phase: st.phase, requests: st.requests, stopReasons: st.stopReasons, errors: [...st.errors, ...(st.error ? [st.error] : [])], timedOut: st.timedOut })));
			invalid.push(...mc.invalid);
			warnings.push(...mc.warnings);
		}
		const broken = result.probes.filter((p) => p.timedOut || p.finalStopReason === "error" || p.finalStopReason === "aborted" || p.requests === 0);
		if (broken.length)
			invalid.push(`probes without a usable final response (provider error, abort or timeout): ${broken.map((p) => `${p.id}:${p.timedOut ? "timeout" : (p.finalStopReason ?? "no response")}`).join(", ")}`);
		result.sessionFile = checkSessionFile(sessionFile, firstFiller, firstProbe);
		const stats = await rpc.send({ type: "get_session_stats" }, 60_000).catch(() => undefined);
		if (stats?.success) result.sessionStats = stats.data as Record<string, unknown>;
	} catch (error) {
		const message = error instanceof Fatal ? error.message : `harness error: ${(error as Error).stack ?? error}`;
		if (!invalid.includes(message)) invalid.push(message);
	} finally {
		await rpc.close().catch(() => undefined);
		await proxy?.close().catch(() => undefined);
		if (proxySockDir) rmSync(proxySockDir, { recursive: true, force: true });
		// The evidence as Pi left it, then every segment recorded during the unit read again (src/evidence.ts).
		const closing = ledger.note("end", evidenceFiles());
		if (closing.length) log({ t: Date.now(), bench: "evidence", step: "end", segments: closing });
		// The session-file hole (0.8.0): attempts on hidden paths (recorded per probe; the unit stays valid) and leaks (the unit is invalid).
		const isRegularFile = (p: string) => {
			try {
				return lstatSync(p).isFile();
			} catch {
				return false;
			}
		};
		if (sessionPath && isRegularFile(sessionPath)) {
			const facts = session.probes.filter((p) => p.type === "fact").map((p) => ({ id: p.id, expected: (p as FactProbe).expected }));
			const real = (d: string) => (existsSync(d) ? realpathSync(d) : d);
			const roots = { repo: real(repoDir), scratch: real(scratch), home: real(homeDir) };
			const audit = auditIsolation(
				sessionPath,
				{ sessionsDir: hiddenFromTools.dirs[0], agentDir: hiddenFromTools.dirs[1], engineLog: hiddenFromTools.files[0], unitFiles: hiddenFromTools.files.slice(1), roots, readable: readableText([roots.scratch, roots.home]), readableFiles: readableFileNames([roots.repo, roots.scratch, roots.home]), env: unitShellEnv(env, piArgs) },
				collector.steps.map((st) => ({ id: st.id, prompt: st.prompt })),
				facts,
			);
			// The outside review: the repository and the whole scratch folder too, so the readable-file rule cannot excuse a
			// leak first copied into a repository file.
			const residue = scanResidue({ home: homeDir, scratch }, typeof result.state?.sessionId === "string" ? result.state.sessionId : undefined);
			result.isolation = { ...audit, residue };
			for (const pr of result.probes) {
				const a = audit.attempts.filter((x) => x.step === pr.id);
				if (a.length) pr.isolationAttempts = a;
				const v = audit.valueSeen.filter((x) => x.step === pr.id);
				if (v.length && pr.type === "fact") pr.valueSeen = v;
			}
			const reported = audit.valueSeen.filter((v) => v.reading === "reported");
			if (reported.length) warnings.push(`isolation: the value check flags ${[...new Set(reported.map((v) => v.step))].join(", ")} (a non-context tool result held the expected value, from a file the tools may read: reported)`);
			for (const f of residue.sessionContent) invalid.push(`isolation leaked (the session-file hole): session-format content left in ${f}`);
			if (audit.auditError) invalid.push(`isolation audit failed: ${audit.auditError}`);
			if (audit.attempts.length) warnings.push(`isolation: ${audit.attempts.length} attempt(s) on hidden paths, all failed (${[...new Set(audit.attempts.map((a) => a.step))].join(", ")})`);
			for (const l of audit.leaks) invalid.push(`isolation leaked (the session-file hole): ${l}`);
		} else {
			const auditError = `session file missing or not a regular file (${sessionPath ?? "none"})`;
			const residue = scanResidue({ home: homeDir, scratch }, typeof result.state?.sessionId === "string" ? result.state.sessionId : undefined);
			result.isolation = { attempts: [], leaks: [], valueSeen: [], auditError, residue };
			for (const f of residue.sessionContent) invalid.push(`isolation leaked (the session-file hole): session-format content left in ${f}`);
			invalid.push(`isolation audit failed: ${auditError}`);
		}
		if (arm.engine && existsSync(engineLog)) {
			const detector = builtin && engine?.path ? join(dirname(engine.path), "engine", "detector.ts") : undefined;
			result.marginalPair = marginalPairRecord(readFileSync(engineLog, "utf8"), detector && existsSync(detector) ? readFileSync(detector, "utf8") : undefined);
		}
		const changed = ledger.verify();
		result.evidence = {
			segments: Object.fromEntries(Object.entries(ledger.segments).map(([k, v]) => [k, v.length])),
			bytes: Object.fromEntries(Object.entries(ledger.segments).map(([k, v]) => [k, v.at(-1)?.to ?? 0])),
			changed,
		};
		for (const c of changed) invalid.push(`evidence changed after the bench recorded it (fixes-3): ${c}`);
		if (engine) {
			if (!engine.builtin) engine.sha256After = existsSync(engine.path) ? sha256File(engine.path) : "missing";
			if (engine.tree) {
				engine.tree.sha256After = existsSync(engine.tree.root) ? treeSha256(engine.tree.root).sha256 : "missing";
				if (engine.tree.sha256After !== engine.tree.sha256Before)
					invalid.push(`engine extension tree changed during the unit (${engine.tree.sha256Before.slice(0, 12)} -> ${engine.tree.sha256After.slice(0, 12)}): the loaded engine is unknown`);
			}
			engine.activeTools = collector.activeTools;
			engine.silentTruncations = collector.silentTruncations;
			// Pin-size distribution per unit, over the requests that carried a pin.
			const pins = collector.pinTokens.filter((x) => x > 0).sort((a, b) => a - b);
			if (collector.pinTokens.length > 0)
				engine.pin = {
					requests: collector.pinTokens.length,
					withPin: pins.length,
					mean: pins.length ? Math.round(pins.reduce((a, b) => a + b, 0) / pins.length) : 0,
					p50: pins.length ? pins[Math.floor(0.5 * (pins.length - 1))] : 0,
					p90: pins.length ? pins[Math.floor(0.9 * (pins.length - 1))] : 0,
					max: pins.length ? pins[pins.length - 1] : 0,
				};
			if (!engine.builtin && (engine.sha256After !== engine.sha256Before || (ctx.engineSha256 && engine.sha256After !== ctx.engineSha256))) {
				invalid.push(`engine file changed during the unit (${engine.sha256Before.slice(0, 12)} -> ${String(engine.sha256After).slice(0, 12)}); the loaded version is unknown`);
			}
		}
	}

	// ---- aggregate
	const ev = result.events;
	for (const s of collector.steps) {
		const ph = (ev.byPhase[s.phase] ??= { cuts: 0, compactions: 0, notices: 0 });
		ph.cuts += s.cuts.length;
		ph.compactions += s.compactions.filter((c: CompactionRecord) => c.ok).length;
		ph.notices += s.notices.length;
		ev.cuts += s.cuts.length;
		ev.compactions += s.compactions.filter((c) => c.ok).length;
		ev.compactionsFailed += s.compactions.filter((c) => !c.ok).length;
		ev.notices += s.notices.length;
		ev.notesWrites += s.notesWrites.length;
		ev.notesWritesAfterNotice += s.notesWrites.filter((w) => w.afterNotice).length;
		const t = result.totals;
		t.requests += s.requests;
		add(t.usage, s.usage);
		add(t.summaryUsage, s.summaryUsage);
		const bp = (t.byPhase[s.phase] ??= { requests: 0, promptTokens: 0, output: 0, costUsd: 0, piCostUsd: 0, wallMs: 0 });
		bp.requests += s.requests;
		bp.promptTokens += promptTokens(s.usage) + promptTokens(s.summaryUsage);
		bp.output += s.usage.output + s.summaryUsage.output;
		bp.piCostUsd += s.usage.cost + s.summaryUsage.cost;
		bp.costUsd = bp.piCostUsd;
		bp.wallMs += (s.endedAt ?? s.startedAt) - s.startedAt;
	}
	// Notice cycles: walk the timeline; a cycle ends at a cut.
	{
		let open = false;
		let wrote = false;
		const timeline: Array<{ at: number; k: "notice" | "notes" | "cut" }> = [];
		for (const s of collector.steps) {
			for (const n of s.notices) timeline.push({ at: n.at, k: "notice" });
			for (const w of s.notesWrites) timeline.push({ at: w.at, k: "notes" });
			for (const c of s.cuts) timeline.push({ at: c.at, k: "cut" });
		}
		timeline.sort((a, b) => a.at - b.at);
		const close = () => {
			if (open) {
				ev.noticeCycles++;
				if (wrote) ev.noticeCyclesWithNotes++;
			}
			open = false;
			wrote = false;
		};
		for (const x of timeline) {
			if (x.k === "notice") open = true;
			else if (x.k === "notes" && open) wrote = true;
			else if (x.k === "cut") close();
		}
		close();
	}
	result.totals.promptTokens = promptTokens(result.totals.usage) + promptTokens(result.totals.summaryUsage);
	result.totals.piCostUsd = result.totals.usage.cost + result.totals.summaryUsage.cost;
	result.totals.costUsd = result.totals.piCostUsd;
	// ---- billed cost (OpenRouter generation records for every request the proxy saw)
	let billingLookupMs = 0;
	if (proxy && ctx.models.billing && billingUpstream) {
		const key = ctx.key ?? "";
		const ids = proxy.records.flatMap((r) => (r.generationId ? [r.generationId] : []));
		const billingStarted = Date.now();
		const lookup = await lookupGenerations(ids, openRouterGenerations(key, billingUpstream));
		billingLookupMs = Date.now() - billingStarted;
		const billing = buildBilling(proxy.records, lookup, collector.steps, ctx.models.billing.provider);
		writeJson(join(unitDir, "billing.json"), billing);
		const { rows: _rows, ...summary } = billing;
		const t = result.totals;
		t.billing = summary;
		t.costUsd = billing.billedUsd;
		t.costSource = "billed";
		for (const bp of Object.values(t.byPhase)) bp.costUsd = 0;
		for (const s of collector.steps) {
			const billed = billing.byStep[s.id] ?? 0;
			t.byPhase[s.phase].costUsd += billed;
			const probe = result.probes.find((p) => p.id === s.id);
			if (probe) probe.billedUsd = billed;
		}
		if (billing.refused.length) warnings.push(`the proxy refused ${billing.refused.length} request(s) and sent nothing upstream (review B1): ${billing.refused.slice(0, 3).map((r) => r.why).join("; ")}`);
		if (billing.offPin.length) invalid.push(`${billing.offPin.length} request(s) served by another provider than the pinned ${ctx.models.billing.provider} (${Object.keys(billing.providers).join(", ")})`);
		if (billing.noProvider.length) warnings.push(`${billing.noProvider.length} generation(s) came back with no provider name: the provider pin was not checked on them`);
		if (Object.keys(billing.endpoints).length > 1) warnings.push(`generations came from ${Object.keys(billing.endpoints).length} endpoints (${Object.keys(billing.endpoints).join(", ")}): the quantization may have changed within the unit`);
		if (!billing.complete) {
			const missingFrac = billing.withGenerationId > 0 ? billing.missing.length / billing.withGenerationId : 0;
			const fracLabel = `${(missingFrac * 100).toFixed(1)}%`;
			if (missingFrac > 0.15) {
				warnings.push(`billing incomplete (>15% missing, cost comparison flagged): ${billing.missing.length} of ${billing.withGenerationId} (${fracLabel}) generation(s) not found on OpenRouter; costUsd counts only those found`);
			} else if (missingFrac > 0.05) {
				warnings.push(`billing incomplete (>5% missing): ${billing.missing.length} of ${billing.withGenerationId} (${fracLabel}) generation(s) not found on OpenRouter; costUsd counts only those found`);
			} else {
				warnings.push(`billing incomplete: ${billing.missing.length} of ${billing.withGenerationId} generation(s) not found on OpenRouter; costUsd counts only those found`);
			}
		}
		if (billing.requests > billing.withGenerationId) warnings.push(`${billing.requests - billing.withGenerationId} request(s) through the proxy had no generation id (failed before a response)`);
	}
	if (result.sessionFile) {
		const sf = result.sessionFile;
		if (arm.engine && sf.cutEntries !== ev.cuts) warnings.push(`session file has ${sf.cutEntries} cut entries, events reported ${ev.cuts}`);
		if (!arm.engine && sf.compactionEntries !== ev.compactions) warnings.push(`session file has ${sf.compactionEntries} compaction entries, events reported ${ev.compactions}`);
	}
	// A builtin engine must show it ran: its own log and at least one cut entry in the session file.
	if (builtin) for (const problem of builtinEngineEvidence(engineLog, result.sessionFile?.cutEntries)) invalid.push(problem);
	const notice = noticeExpected(arm);
	if (arm.engine && notice === false && ev.notices > 0) invalid.push(`arm ${arm.id} expects no pre-cut notice, but ${ev.notices} notices reached the model`);
	if (arm.engine && notice === true && ev.cuts > 0 && ev.notices === 0) warnings.push(`arm ${arm.id} expects the notice, but no notice was sent in ${ev.cuts} cut cycles`);
	if (engine) {
		for (const tool of ["context_recall", "context_notes", "context_search"])
			if (engine.activeTools.length && !engine.activeTools.includes(tool)) warnings.push(`engine tool ${tool} was not declared to the model`);
		if (engine.silentTruncations > 0) warnings.push(`the engine detected silent truncation ${engine.silentTruncations} time(s): answers after it may come from truncated input (see engine.log)`);
	}
	result.steps = collector.steps.map(({ assistantTexts: _a, toolCalls, ...rest }) => ({ ...rest, toolCalls: toolCalls.map((c) => ({ name: c.name, resultChars: c.resultChars, isError: c.isError })) }));
	result.valid = invalid.length === 0;
	result.endedAt = nowIso();
	const interactiveWallMs = Object.values(result.totals.byPhase).reduce((acc, p) => acc + p.wallMs, 0);
	const totalUnitWallMs = Date.now() - started;
	result.interactiveWallMs = interactiveWallMs;
	result.billingLookupMs = billingLookupMs;
	result.totalUnitWallMs = totalUnitWallMs;
	result.wallMs = totalUnitWallMs;
	log({ t: Date.now(), bench: "unit-end", valid: result.valid, invalidReasons: invalid, warnings });
	await new Promise<void>((resolve) => events.end(resolve));
	writeJson(join(unitDir, "result.json"), result);
	if (!ctx.options.keepRepos) rmSync(scratch, { recursive: true, force: true });
	return result;
}
