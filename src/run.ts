/**
 * Runs a profile: every arm and session it lists, interleaved in a seeded random order (order.ts), with
 * a small worker pool. Writes run.json, one directory per unit, units.jsonl (one line per finished
 * unit) and the summary.
 *
 * Before anything starts, the pins are checked (prereg.ts): task set sha256, agent commit, engine
 * sha256, and for a paid run a clean, committed checkout of this repository. The engine file is
 * re-hashed before every unit and after the run; a change stops the run.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { probeInvalidProblem } from "./armfail.ts";
import { endpointCheck, fetchKeyUsage } from "./billing.ts";
import { type ArmConfig, checkEnv, fillPlaceholders, isBuiltinEngine, isRemoteUrl, loadArms, loadDecision, loadModels, paidRun, piCli, type loadProfile } from "./config.ts";
import { estimateUnitUpperBound } from "./estimate.ts";
import { unitOrder } from "./order.ts";
import { buildTreeSha256, verifyBuild } from "./build.ts";
import { checkIsolation, HIDDEN, hiddenFromUnits, type IsolationInfo, setRunHide, unitHide } from "./isolation.ts";
import { checkPins } from "./prereg.ts";
import { safeGit } from "./safegit.ts";
import { type KeySource, readKey } from "./key.ts";
import { requestMarkers } from "./markers.ts";
import { rotatePreResumeArtifacts, summarizeRun, writeAttemptLedger } from "./summarize.ts";
import type { Session, TaskSet } from "./taskgen.ts";
import { type AgentBuild, builtinEntryPath, runUnit, type RunContext, type UnitResult, UNIT_MAX_MS } from "./unit.ts";
import { nowIso, parseJsonlSafe, readJson, sha256, sha256File, writeJson } from "./util.ts";

export interface RunArgs {
	profile: ReturnType<typeof loadProfile>;
	profilePath: string;
	benchRoot: string;
	/** Overrides of the profile's arms and sessions (refused for a paid profile: it runs as registered). */
	armIds?: string[];
	sessions?: string;
	runDir: string;
	/** Agent build checkouts by name (`--agent <name>=<dir>`; `--pi <dir>` is the "stock" build). */
	agentRoots: Record<string, string>;
	enginePath?: string;
	concurrency?: number;
	resume: boolean;
	promptTimeoutMs?: number;
	probeInvalid: boolean;
	keepRepos: boolean;
	logDeltas: boolean;
	capChars: number;
	scratchRoot: string;
	/** Run units without bubblewrap (development only; recorded in run.json, refused for a paid profile). */
	unisolated?: boolean;
	/** Where the key comes from (src/key.ts, review B2): a 0600 file or stdin, never the environment. */
	key: KeySource;
	/**
	 * Where the earlier runs a version 4 decision names are (review M3): the run's own summary reads them there, and
	 * every unit gets the folder hidden (M2). Default: the folder holding the run.
	 */
	referenceRuns?: string;
	/** The folder of verified tokenizer files, named by sha256, that a profile's tokenizerFiles pins. */
	tokenizerDir?: string;
	/** Optional hard spend cap (USD): stops starting new units once cumulative billed/computed spend reaches it. */
	maxSpendUsd?: number;
}

/**
 * The unit time limit (src/unit.ts UNIT_MAX_MS): 60 minutes. BENCH_UNIT_MAX_MIN sets another for a run that is not
 * paid (the mock's limit tests); a paid run refuses it.
 */
export function unitLimit(paid: boolean, env = process.env): number {
	const v = env.BENCH_UNIT_MAX_MIN;
	if (v === undefined || v === "") return UNIT_MAX_MS;
	if (paid) throw new Error("BENCH_UNIT_MAX_MIN is for runs that are not paid: a paid run keeps the 60-minute unit limit");
	const n = Number(v);
	if (!(n > 0)) throw new Error(`BENCH_UNIT_MAX_MIN must be a number of minutes above 0, not ${JSON.stringify(v)}`);
	return n * 60_000;
}

/** The tokenizer folder a profile's tokenizerFiles needs: given, and holding every pinned file (checked again per unit). */
export function tokenizerDir(files: { pins: Array<{ sha256: string }> }, dir: string | undefined): string {
	if (!dir) throw new Error("the profile pins tokenizer files (tokenizerFiles): give the folder that holds them with --tokenizer-dir");
	const missing = files.pins.filter((p) => !existsSync(join(dir, p.sha256)));
	if (missing.length) throw new Error(`--tokenizer-dir ${dir} lacks ${missing.map((p) => p.sha256.slice(0, 12)).join(", ")}`);
	return resolve(dir);
}

export async function runProfile(a: RunArgs): Promise<UnitResult[]> {
	const arms = loadArms(a.profile.paths.arms);
	const models = loadModels(a.profile.paths.models);
	// Review R6: paid is derived from the models file (a billing upstream off this machine), not taken from the profile.
	const charged = paidRun(a.profile, models);
	const p = { ...a.profile, paid: charged.paid };
	if (charged.paid) console.log(`paid run: ${charged.why}`);
	if (p.paid && (a.armIds || a.sessions) && p.reruns !== "subset") throw new Error(`profile ${p.name} is a paid run (${charged.why}): it runs the arms and sessions it registers (no --arms or --sessions)`);
	if (p.paid && a.armIds?.some((x) => !p.armIds.includes(x))) throw new Error(`profile ${p.name} is a paid run: --arms may only name arms it registers (${p.armIds.join(", ")})`);
	const decision = loadDecision(p.paths.decision);
	const refused = probeInvalidProblem(decision, a.probeInvalid);
	if (refused) throw new Error(refused);
	const missing = checkEnv(models);
	if (missing.length) throw new Error(`missing environment variables for ${models.name}: ${missing.join(", ")} (export them)`);
	// Review B2: the key is read once, from a file or stdin, and held in memory; the harness's environment must not hold it.
	const key = models.billing ? readKey(models.billing.keyEnv, a.key) : "";
	const armIds = a.armIds ?? p.armIds;
	const selected = armIds.map((id) => {
		const arm = arms.arms.find((x) => x.id === id);
		if (!arm) throw new Error(`unknown arm ${id} (configured: ${arms.arms.map((x) => x.id).join(", ")})`);
		if (!models.roles[arm.modelRole]) throw new Error(`arm ${id} needs model role "${arm.modelRole}", which ${models.name} does not define`);
		return arm;
	});
	// An engine arm is only ever compared with a stock arm at the same thinking level: a paid run with stock arms must
	// carry one per engine thinking level. A run without stock arms (an A/B of two engine variants) needs none.
	if (p.paid && selected.some((x) => !x.engine))
		for (const e of selected.filter((x) => x.engine)) {
			const level = models.roles[e.modelRole].thinking ?? "off";
			if (!selected.some((x) => !x.engine && (models.roles[x.modelRole].thinking ?? "off") === level))
				throw new Error(`arm ${e.id} runs at thinking ${level}, but the run has no stock arm at thinking ${level}; add one (e.g. stock-high for engine-high)`);
		}
	// The agent builds the selected arms run; each needs a checkout.
	const agentNames = [...new Set(selected.map((x) => x.agent ?? "stock"))];
	for (const n of agentNames) {
		if (!(n in p.agents)) throw new Error(`arm uses agent build "${n}", which profile ${p.name} does not list under "agents"`);
		if (!a.agentRoots[n]) throw new Error(`agent build "${n}" needs a checkout: pass --agent ${n}=<dir>${n === "stock" ? " (or --pi <dir>)" : ""}`);
	}
	// A builtin engine is loaded from its build's checkout: the entry must be there before anything starts.
	for (const x of selected.filter(isBuiltinEngine)) {
		const entry = builtinEntryPath(resolve(a.agentRoots[x.agent ?? "stock"]), x);
		if (!existsSync(entry)) throw new Error(`arm ${x.id}: engine entry ${x.engine?.entry} not found in agent build ${x.agent ?? "stock"} (${entry})`);
	}
	const usesEngine = selected.some((x) => x.engine && !isBuiltinEngine(x));
	const enginePath = a.enginePath ? resolve(a.enginePath) : undefined;
	if (usesEngine && !enginePath) throw new Error("an arm loads the engine: pass --engine <file>");
	if (usesEngine && !existsSync(enginePath!)) throw new Error(`engine file not found: ${enginePath}`);
	// Units get the bench checkout hidden, task set included; a task set kept elsewhere would stay in sight.
	const benchRootReal = canonicalPath(a.benchRoot);
	if (!canonicalPath(p.paths.taskset).startsWith(`${benchRootReal}/`)) throw new Error(`the task set ${p.paths.taskset} lies outside the bench checkout ${a.benchRoot}, which units get hidden; keep it inside`);
	const tasksetText = readFileSync(p.paths.taskset);
	const taskset = JSON.parse(tasksetText.toString("utf8")) as TaskSet;
	const sessionsKey = a.sessions ?? p.sessions;
	const sessionIds = taskset.subsets[sessionsKey] ?? sessionsKey.split(",").map((s) => s.trim());
	const sessions = sessionIds.map((id) => {
		const s = taskset.sessions.find((x) => x.id === id);
		if (!s) throw new Error(`unknown session ${id}`);
		return s;
	});
	const profileRegistered = taskset.subsets[p.sessions] ?? p.sessions.split(",").map((x) => x.trim());
	// A paid rerun or retry (profile reruns "subset") runs only sessions the profile registers.
	if (p.paid && a.sessions) {
		const extra = sessionIds.filter((id) => !profileRegistered.includes(id));
		if (extra.length) throw new Error(`profile ${p.name} is a paid run: --sessions may only name sessions it registers (not ${extra.join(", ")})`);
	}
	const isSubsetRun = sessionIds.length !== profileRegistered.length || profileRegistered.some((id) => !sessionIds.includes(id));
	const runDir = canonicalPath(a.runDir);
	const scratchRoot = canonicalPath(a.scratchRoot);
	const referenceRunsReal = a.referenceRuns ? canonicalPath(a.referenceRuns) : undefined;
	const runName = basename(runDir);
	// git on the agent builds and the checkout (src/safegit.ts) hides what every unit's sandbox hides.
	setRunHide(unitHide({ runDir, scratchRoot, benchRoot: benchRootReal, referenceRuns: referenceRunsReal }));

	// ---- pins and pre-registration (nothing has been started or spent yet)
	const engineSha = usesEngine ? sha256File(enginePath!) : undefined;
	const pins = checkPins({
		paid: p.paid,
		benchRoot: a.benchRoot,
		files: [a.profilePath, p.paths.arms, p.paths.models, p.paths.decision, p.paths.taskset, ...(p.paths.criteria ? [p.paths.criteria] : [])],
		agents: agentNames.map((n) => ({ name: n, root: a.agentRoots[n], commit: p.agents[n].commit })),
		usesEngine,
		engineSha256: p.engine.sha256,
		engineActualSha256: engineSha,
		tasksetSha256: p.taskset.sha256,
		tasksetActualSha256: sha256(tasksetText),
		decisionSha256: p.decisionSha256,
		decisionActualSha256: sha256File(p.paths.decision),
		criteriaSha256: p.criteria?.sha256,
		criteriaActualSha256: p.paths.criteria && existsSync(p.paths.criteria) ? sha256File(p.paths.criteria) : undefined,
	});
	if (!pins.ok) throw new Error(`refusing to start ${p.name}:\n  - ${pins.problems.join("\n  - ")}`);
	// Review R5: a paid run starts only from builds the bench made from a fresh clone of each pinned commit, unchanged
	// since (the whole tree, dist/ and node_modules included, hashes as recorded at build time).
	const builds: Record<string, ReturnType<typeof verifyBuild>> = {};
	for (const n of agentNames) {
		console.log(`agent ${n}: checking the build record and hashing ${resolve(a.agentRoots[n])}`);
		builds[n] = verifyBuild(resolve(a.agentRoots[n]), p.agents[n].commit);
		if (builds[n].problems.length && p.paid) throw new Error(`refusing to start ${p.name}:\n  - ${builds[n].problems.join("\n  - ")}`);
		if (builds[n].problems.length) console.log(`WARNING: agent ${n}: ${builds[n].problems.join("; ")}`);
	}
	// Isolation (src/isolation.ts): a run refuses to start when bwrap cannot build its sandboxes here, unless it is
	// explicitly unisolated (development only, never paid).
	let isolation: IsolationInfo;
	if (a.unisolated) {
		if (p.paid) throw new Error(`profile ${p.name} is a paid run: it cannot run --unisolated`);
		isolation = { mode: "none", reason: "--unisolated (development only): units are not isolated" };
		console.log("WARNING: --unisolated: units can read the whole machine (LIMITATIONS.md, \"Isolation\")");
	} else {
		const check = checkIsolation();
		if (check.problems.length) throw new Error(`refusing to start ${p.name}: unit isolation is not available:\n  - ${check.problems.join("\n  - ")}\n(--unisolated runs without it, for development only)`);
		isolation = check.info;
		// Review minors (scratch refusal): every unit sees the root read-only, so a run's leftovers are out of a later
		// unit's sight only inside the trees each unit gets empty (/tmp, /var/tmp, /run/user, /home). An isolated run keeps
		// its run folder and scratch folder there, so no earlier run's leftovers are readable, wherever --scratch points.
		const outside = [runDir, scratchRoot].filter((d) => !hiddenFromUnits(d));
		if (outside.length) throw new Error(`refusing to start ${p.name}: ${outside.join(" and ")} lie outside ${HIDDEN.join(", ")}, which every unit gets empty; a later unit could read what this run leaves there`);
	}
	const previous = existsSync(`${runDir}/run.json`) ? readJson<Record<string, unknown> & { engine?: { sha256?: string }; benchCommit?: string; isolation?: { mode?: string } }>(`${runDir}/run.json`) : undefined;
	if (previous && !a.resume) throw new Error(`${runDir} already holds a run; use a new directory (or --resume)`);
	// A resume needs a run to resume: --resume on a new folder would skip the scratch check of this run's own folder.
	if (a.resume && !previous) throw new Error(`${runDir} holds no run (no run.json): nothing to resume`);
	const leftovers = scratchLeftovers(scratchRoot, runName, !!a.resume);
	if (leftovers.length)
		throw new Error(
			`refusing to start ${p.name}: the scratch folder ${scratchRoot} holds files from an earlier run (${leftovers.join(", ")}). A unit's agent can read them (LIMITATIONS.md, "Isolation"). Move or delete them first; the bench never deletes them itself.`,
		);
	if (a.resume && previous && "referenceRuns" in previous && (previous.referenceRuns ?? null) !== (referenceRunsReal ?? null))
		throw new Error(`this run started with --reference-runs ${String(previous.referenceRuns ?? "(none)")}; resume it with the same`);
	if (a.resume && previous && (previous.isolation?.mode ?? "none") !== isolation.mode)
		throw new Error(`this run started with isolation "${previous.isolation?.mode ?? "none"}", now "${isolation.mode}"; refusing to resume`);
	if (a.resume && previous?.engine?.sha256 && previous.engine.sha256 !== engineSha)
		throw new Error(`engine changed since this run started (${previous.engine.sha256.slice(0, 12)} -> ${String(engineSha).slice(0, 12)}); refusing to resume`);
	// The quantization check (fixes-2, review minor): the endpoint each pinned model's routing names, from OpenRouter's
	// endpoints list, with its quantization. A paid run refuses to start when the pin names no endpoint or another
	// quantization.
	const endpoints: Array<Awaited<ReturnType<typeof endpointCheck>>> = [];
	const billingBase = models.billing ? fillPlaceholders(models.billing.upstream, Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[0].startsWith("BENCH_") && e[1] !== undefined))) : undefined;
	const keyUsageStart = billingBase && key && isRemoteUrl(billingBase) ? await fetchKeyUsage(billingBase, key) : undefined;
	if (models.billing && billingBase) {
		const base = billingBase;
		const seen = new Set<string>();
		for (const x of selected) {
			const role = models.roles[x.modelRole];
			const prov = models.piModelsJson.providers[role.provider] as { models?: Array<{ id: string; compat?: { openRouterRouting?: { order?: string[] } } }> };
			const pin = prov.models?.find((m) => m.id === role.model)?.compat?.openRouterRouting?.order?.[0];
			if (!pin || seen.has(`${role.model} ${pin}`)) continue;
			seen.add(`${role.model} ${pin}`);
			const e = await endpointCheck(base, key, role.model, pin).catch((error): Awaited<ReturnType<typeof endpointCheck>> => ({ model: role.model, pin, providerEndpoints: 0, problem: `endpoints list: ${(error as Error).message}` }));
			endpoints.push(e);
			console.log(`endpoint pin ${pin} for ${role.model}: ${e.problem ?? `${e.found?.provider} ${e.found?.tag}, quantization ${e.found?.quantization} (${e.providerEndpoints} endpoint(s) of that provider)`}`);
			if (e.problem && p.paid) throw new Error(`refusing to start ${p.name}: ${e.problem}`);
		}
	}
	const enginePin = usesEngine ? { path: enginePath!, sha256: engineSha!, bytes: statSync(enginePath!).size, pinnedAt: nowIso() } : undefined;
	const fileSha = (f: string) => sha256File(f);
	// What a paid resume must find unchanged (review R7), recorded in run.json at the start.
	const pinsNow: RunPins = {
		profileSha256: fileSha(a.profilePath),
		benchCommit: pins.bench?.commit,
		decisionSha256: fileSha(p.paths.decision),
		modelsSha256: fileSha(p.paths.models),
		armsSha256: fileSha(p.paths.arms),
		tasksetSha256: sha256(tasksetText),
		agents: Object.fromEntries(agentNames.map((n) => [n, { commit: pins.agents[n]?.commit ?? "unknown", tree: builds[n]?.treeNow?.sha256 ?? null }])),
		engineSha256: engineSha ?? null,
		isolation: isolation.mode,
		orderSeed: p.orderSeed,
		sessions: sessionIds,
		armOrder: selected.map((x) => x.id),
	};
	if (a.resume && previous && resumedAsPaid(previous, p.paid)) {
		const problems = resumeProblems(previous, pinsNow);
		if (problems.length) throw new Error(`refusing to resume paid run ${runName}: every pin must equal run.json's (review R7):\n  - ${problems.join("\n  - ")}`);
	}
	if (enginePin) console.log(`engine pinned for this run: ${enginePin.path} sha256 ${enginePin.sha256}`);

	const version = (root: string) => {
		try {
			return readJson<{ version: string }>(resolve(root, "packages/coding-agent/package.json")).version;
		} catch {
			return "unknown";
		}
	};
	const agents: Record<string, AgentBuild> = Object.fromEntries(
		agentNames.map((n) => [n, { name: n, root: resolve(a.agentRoots[n]), cli: piCli(a.agentRoots[n]), commit: pins.agents[n]?.commit ?? "unknown" }]),
	);
	const ctx: RunContext = {
		runDir,
		runName,
		agents,
		arms,
		models,
		enginePath,
		engineSha256: enginePin?.sha256,
		// The proxy flags Pi's summarization prompts and the decision file's allowlisted auxiliary request kinds (R4).
		requestMarkers: requestMarkers(decision),
		key,
		benchRoot: benchRootReal,
		referenceRuns: referenceRunsReal,
		tasksetSha256: sha256(tasksetText),
		options: {
			promptTimeoutMs: a.promptTimeoutMs ?? p.promptTimeoutMs ?? models.promptTimeoutMs ?? 900_000,
			probeInvalid: a.probeInvalid,
			keepRepos: a.keepRepos,
			logDeltas: a.logDeltas,
			capChars: a.capChars,
			scratchRoot,
			isolation: isolation.mode,
			unitMaxMs: unitLimit(p.paid),
			...(p.tokenizerFiles ? { tokenizers: { from: tokenizerDir(p.tokenizerFiles, a.tokenizerDir), arms: p.tokenizerFiles.arms, pins: p.tokenizerFiles.pins } } : {}),
			...(p.fixedFillerSteps !== undefined ? { fixedFillerSteps: p.fixedFillerSteps } : {}),
			...(p.fixedPreReplantSteps !== undefined ? { fixedPreReplantSteps: p.fixedPreReplantSteps } : {}),
			...(p.fixedPostReplantSteps !== undefined ? { fixedPostReplantSteps: p.fixedPostReplantSteps } : {}),
			...(p.minFillerEvents !== undefined ? { minFillerEvents: p.minFillerEvents } : {}),
			...(p.enforcePlantExposure !== undefined || taskset.variant === "r3" ? { enforcePlantExposure: p.enforcePlantExposure ?? taskset.variant === "r3" } : {}),
		},
	};
	const priorCap =
		a.resume && typeof previous?.maxSpendUsd === "number" && Number.isFinite(previous.maxSpendUsd) && previous.maxSpendUsd > 0
			? previous.maxSpendUsd
			: undefined;
	const effectiveMaxSpendUsd = a.maxSpendUsd ?? priorCap;
	const remoteBilling = Boolean(billingBase && key && isRemoteUrl(billingBase));
	const order = unitOrder(sessions, selected, p.orderSeed);
	if (!previous)
		writeJson(`${runDir}/run.json`, {
			runName,
			startedAt: nowIso(),
			profile: { name: p.name, path: relative(a.benchRoot, a.profilePath), sha256: fileSha(a.profilePath), paid: a.profile.paid },
			// Review R6: paid as the models file makes it, and why; the gate's verdict is printed only for a paid,
			// clean, pinned run (summarize.ts gateStanding). recordVersion 2: the fields fixes-2 adds (builds, paid).
			paid: { paid: p.paid, why: charged.why },
			recordVersion: 2,
			pins: pinsNow,
			endpointCheck: endpoints,
			benchCommit: pins.bench?.commit,
			benchUncommittedChanges: pins.bench?.changes.length ?? null,
			decisionSha256: fileSha(p.paths.decision),
			...(p.paths.criteria ? { criteria: { path: relative(a.benchRoot, p.paths.criteria), sha256: fileSha(p.paths.criteria) } } : {}),
			mock: JSON.stringify([models.billing ?? null, models.piModelsJson.providers]).includes("BENCH_MOCK_BASE_URL"),
			billing: models.billing ?? null,
			armOrder: selected.map((x) => x.id),
			arms: selected,
			commonSettings: arms.common,
			engine: enginePin ? { ...enginePin, path: basename(enginePin.path) } : null,
			modelsConfig: models.name,
			roles: models.roles,
			taskset: relative(a.benchRoot, p.paths.taskset),
			tasksetSha256: ctx.tasksetSha256,
			tasksetSeed: taskset.seed,
			tokenizer: p.tokenizer ?? null,
			isolation,
			referenceRuns: referenceRunsReal ?? null,
			sessions: sessionIds,
			profileSessions: profileRegistered,
			subset: isSubsetRun,
			orderSeed: p.orderSeed,
			unitOrder: order.map((u) => `${u.arm.id}/${u.session.id}`),
			agents: Object.fromEntries(
				Object.values(agents).map((g) => {
					const b = builds[g.name];
					const build = b?.record ? { ...b.record, treeSha256AtStart: b.treeNow?.sha256, ok: b.problems.length === 0 } : null;
					return [g.name, { commit: g.commit, pinned: p.agents[g.name].commit, version: version(g.root), untrackedFiles: gitUntracked(g.root), build }];
				}),
			),
			node: process.version,
			platform: `${process.platform} ${process.arch}`,
			options: { ...ctx.options, scratchRoot: undefined },
			concurrency: a.concurrency ?? p.concurrency,
			maxSpendUsd: effectiveMaxSpendUsd ?? null,
			...(remoteBilling && keyUsageStart !== undefined ? { pendingKeySpendStartUsd: keyUsageStart } : {}),
		});
	else {
		// Reconcile any unclosed key-usage segment left behind by a prior crashed/SIGKILLed invocation before
		// persisting the new invocation's starting key reading and effective spend cap.
		const prevPending =
			typeof previous.pendingKeySpendStartUsd === "number" && Number.isFinite(previous.pendingKeySpendStartUsd)
				? previous.pendingKeySpendStartUsd
				: undefined;
		const closedKeySpend =
			remoteBilling && prevPending !== undefined
				? accumulateKeySpend(previous.keySpend, prevPending, keyUsageStart)
				: (previous.keySpend as KeySpendRecord | undefined);
		writeJson(`${runDir}/run.json`, {
			...previous,
			...(closedKeySpend ? { keySpend: closedKeySpend } : {}),
			maxSpendUsd: effectiveMaxSpendUsd ?? null,
			...(remoteBilling && keyUsageStart !== undefined ? { pendingKeySpendStartUsd: keyUsageStart } : { pendingKeySpendStartUsd: undefined }),
		});
	}

	const queue = order.slice();
	const results: UnitResult[] = [];
	let done = 0;
	const reserveCache = new Map<string, number>();
	const reserveFor = (arm: ArmConfig, session: Session): number => {
		const k = `${arm.id}/${session.id}`;
		const cached = reserveCache.get(k);
		if (cached !== undefined) return cached;
		const est = p.paid
			? estimateUnitUpperBound(arm, models, session, {
					fixedFillerSteps: p.fixedFillerSteps,
					fixedPreReplantSteps: p.fixedPreReplantSteps,
					fixedPostReplantSteps: p.fixedPostReplantSteps,
					minFillerEvents: p.minFillerEvents,
				})
			: 0;
		reserveCache.set(k, est);
		return est;
	};
	const budget = new SpendBudget(effectiveMaxSpendUsd);
	const total = queue.length;
	let aborted: string | undefined;
	// Pre-account already-completed units AND reconcile interrupted partial unit directories on resume
	// BEFORE any worker launches a new paid unit.
	let interruptedAttempts: InterruptedAttempt[] = [];
	if (a.resume) {
		const runMeta = readJson<Record<string, unknown>>(`${runDir}/run.json`);
		const priorKeyDelta =
			typeof (runMeta.keySpend as KeySpendRecord | undefined)?.deltaUsd === "number" &&
			Number.isFinite((runMeta.keySpend as KeySpendRecord).deltaUsd) &&
			((runMeta.keySpend as KeySpendRecord).deltaUsd as number) > 0
				? ((runMeta.keySpend as KeySpendRecord).deltaUsd as number)
				: undefined;
		const prevInterrupted = Array.isArray(runMeta.interruptedAttempts) ? (runMeta.interruptedAttempts as InterruptedAttempt[]) : [];
		interruptedAttempts = reconcileInterruptedUnits(runDir, order, {
			budget,
			reserveFor,
			keySpendDeltaUsd: priorKeyDelta,
			previousAttempts: prevInterrupted,
		});
		if (interruptedAttempts.length) {
			writeJson(`${runDir}/run.json`, { ...runMeta, interruptedAttempts: [...prevInterrupted, ...interruptedAttempts] });
			console.log(`resume: archived ${interruptedAttempts.length} interrupted partial unit attempt(s) into ${runDir}/interrupted-attempts/`);
		}
		const hasRemaining = order.some((job) => !existsSync(`${runDir}/units/${job.arm.id}/${job.session.id}/result.json`));
		if (hasRemaining) {
			const capReason = budget.capReason();
			if (capReason) aborted ??= capReason;
		}
	}
	const engineStill = (): boolean => {
		if (!enginePin) return true;
		const now = existsSync(enginePin.path) ? sha256File(enginePin.path) : "missing";
		if (now === enginePin.sha256) return true;
		aborted ??= `engine file changed mid-run (${enginePin.sha256.slice(0, 12)} -> ${now.slice(0, 12)}); no further unit was started`;
		return false;
	};
	const persistKeySpendSegment = async (reason?: string): Promise<KeySpendRecord | undefined> => {
		const cur = readJson<Record<string, unknown>>(`${runDir}/run.json`);
		const keyUsageEnd = remoteBilling ? await fetchKeyUsage(billingBase!, key) : undefined;
		const keySpend = remoteBilling ? accumulateKeySpend(cur.keySpend, keyUsageStart, keyUsageEnd) : (cur.keySpend as KeySpendRecord | undefined);
		const next: Record<string, unknown> = { ...cur, ...(keySpend ? { keySpend } : {}) };
		delete next.pendingKeySpendStartUsd;
		if (reason) next.aborted = reason;
		writeJson(`${runDir}/run.json`, next);
		return keySpend;
	};
	let signalStopping = false;
	const onSignal = (sig: NodeJS.Signals) => {
		if (signalStopping) return;
		signalStopping = true;
		aborted ??= `interrupted by ${sig}`;
		queue.length = 0;
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const worker = async () => {
		for (let job = queue.shift(); job; job = queue.shift()) {
			const resultPath = `${runDir}/units/${job.arm.id}/${job.session.id}/result.json`;
			let r: UnitResult;
			if (a.resume && existsSync(resultPath)) {
				r = readJson<UnitResult>(resultPath);
				done++;
				console.log(`[${done}/${total}] ${job.arm.id} ${job.session.id} resumed (${r.valid ? "valid" : "invalid"})`);
				results.push(r);
				continue;
			}
			if (aborted || (job.arm.engine && !engineStill())) {
				queue.length = 0;
				break;
			}
			const upperBound = reserveFor(job.arm, job.session);
			const reservation = budget.tryReserve(upperBound, job.arm.id);
			if (!reservation.ok) {
				// If another worker holds an active reservation and settled spend has not yet reached the cap
				// and no unresolved billing hold is active, requeue this job and wait for an in-flight unit to settle.
				if (budget.reserved > 0 && !budget.capReason() && !budget.unresolvedReason) {
					queue.unshift(job);
					await budget.waitForSettlement();
					continue;
				}
				aborted ??= reservation.reason;
				queue.length = 0;
				break;
			}
			try {
				r = await runUnit(ctx, job.arm, job.session);
			} catch (err) {
				budget.cancel(reservation.id);
				throw err;
			}
			const settled = settledUnitBudgetCharge(r, reservation.amount);
			budget.release(reservation.id, settled.chargeUsd, {
				armId: job.arm.id,
				unresolved: settled.unresolved,
				reason: settled.reason,
			});
			results.push(r);
			if (job.arm.engine) engineStill();
			done++;
			appendFileSync(`${runDir}/units.jsonl`, `${JSON.stringify({ unit: r.unitId, arm: r.arm, session: r.session, valid: r.valid, invalidReasons: r.invalidReasons, warnings: r.warnings, wallMs: r.wallMs, interactiveWallMs: r.interactiveWallMs, billingLookupMs: r.billingLookupMs, costUsd: r.totals.costUsd, piCostUsd: r.totals.piCostUsd })}\n`);
			const facts = r.probes.filter((p) => p.type === "fact");
			const tasks = r.probes.filter((p) => p.type === "task");
			console.log(
				`[${done}/${total}] ${r.arm} ${r.session} ${r.valid ? "valid" : `INVALID (${r.invalidReasons.join("; ")})`} ` +
					`filler=${r.filler.stepsRun} cuts=${r.events.cuts} compactions=${r.events.compactions} notices=${r.events.notices} ` +
					`facts=${facts.filter((f) => f.type === "fact" && f.score.exact).length}/${facts.length} tasks=${tasks.filter((t) => t.type === "task" && t.score.success).length}/${tasks.length} ` +
					`cost=$${r.totals.costUsd.toFixed(4)} (${r.totals.costSource}) ${(r.wallMs / 1000).toFixed(1)}s`,
			);
		}
	};
	let workerErr: unknown;
	let keySpend: KeySpendRecord | undefined;
	try {
		await Promise.all(Array.from({ length: Math.max(1, a.concurrency ?? p.concurrency) }, worker));
	} catch (err) {
		workerErr = err;
		aborted ??= `worker error: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		keySpend = await persistKeySpendSegment(workerErr ? aborted : undefined).catch(() => undefined);
	}
	if (workerErr) throw workerErr;
	const info = readJson<Record<string, unknown>>(`${runDir}/run.json`);
	// Review R5: each bench-built agent hashed again at the end, and compared with the hash run.json kept at the start
	// (fixes-3: not with the build's own record, which lives in the build folder).
	const buildsAtEnd = Object.fromEntries(Object.entries(builds).filter(([, b]) => b.record && b.treeNow).map(([n]) => [n, buildTreeSha256(resolve(a.agentRoots[n])).sha256]));
	for (const [n, sha] of Object.entries(buildsAtEnd)) if (sha !== builds[n].treeNow?.sha256) console.log(`WARNING: agent ${n}'s build changed during the run (tree sha256 ${String(builds[n].treeNow?.sha256).slice(0, 12)} at the start, ${sha.slice(0, 12)} at the end)`);
	const finalInfo: Record<string, unknown> = {
		...info,
		...(keySpend ? { keySpend } : {}),
		engineSha256AtEnd: enginePin ? (existsSync(enginePin.path) ? sha256File(enginePin.path) : "missing") : undefined,
		agentTreeSha256AtEnd: buildsAtEnd,
		finishedAt: nowIso(),
	};
	delete finalInfo.pendingKeySpendStartUsd;
	if (aborted) finalInfo.aborted = aborted;
	else delete finalInfo.aborted;
	writeJson(`${runDir}/run.json`, finalInfo);
	// The run's own record is written once (review R3): an aborted run writes `summary-at-abort-<stamp>`,
	// while a cleanly completed resumed run rotates any prior pre-resume root snapshots into
	// `history/pre-resume-<stamp>/`, writes canonical root summary.{md,json} + probes.jsonl, and writes
	// `attempt-ledger.json` reconciling all attempts.
	const stamp = nowIso().replace(/[:.]/g, "-");
	let out: string | undefined;
	if (aborted) {
		out = `summary-at-abort-${stamp}`;
	} else if (a.resume) {
		const rotated = rotatePreResumeArtifacts(runDir, stamp);
		if (rotated.moved.length) console.log(`archived pre-resume summaries to ${rotated.historyDir}: ${rotated.moved.join(", ")}`);
		out = undefined;
	} else if (existsSync(join(runDir, "summary.md"))) {
		out = `summary-after-resume-${stamp}`;
	}
	const { markdown } = summarizeRun(runDir, decision, { decisionPath: p.paths.decision, out, referenceRuns: referenceRunsReal });
	if (!aborted && a.resume) {
		const ledger = writeAttemptLedger(runDir);
		console.log(`attempt ledger: ${runDir}/attempt-ledger.json (${ledger.finalValidUnits}/${ledger.scheduledUnits} valid, ${ledger.totalAttempts} total attempts)`);
	}
	console.log(`\nsummary: ${runDir}/${out ?? "summary"}.md\n`);
	console.log(markdown.split("\n## Decisions")[1] ? `## Decisions${markdown.split("\n## Decisions")[1]}` : "");
	if (aborted) throw new Error(`run aborted: ${aborted}`);
	return results;
}

export interface KeySpendSegment {
	startUsd: number | null;
	endUsd: number | null;
	deltaUsd: number | null;
	incomplete?: boolean;
	anomalous?: boolean;
}

export interface KeySpendRecord {
	segments: KeySpendSegment[];
	deltaUsd: number | null;
	incomplete: boolean;
	anomalous: boolean;
	startUsd?: number | null;
	endUsd?: number | null;
}

/**
 * Accumulates OpenRouter key-usage spend across initial and `--resume` invocations.
 * Never overwrites prior segments, marks missing start/end readings `incomplete: true`,
 * and marks negative deltas (`endUsd < startUsd`) `anomalous: true` instead of clamping to 0.
 */
export function accumulateKeySpend(previous: unknown, startUsd: number | undefined, endUsd: number | undefined): KeySpendRecord {
	const prevSegments: KeySpendSegment[] = [];
	if (previous && typeof previous === "object") {
		const p = previous as Record<string, unknown>;
		if (Array.isArray(p.segments)) {
			for (const s of p.segments) {
				if (s && typeof s === "object") prevSegments.push(s as KeySpendSegment);
			}
		} else if (typeof p.startUsd === "number" || typeof p.endUsd === "number" || typeof p.deltaUsd === "number") {
			const ps = typeof p.startUsd === "number" && Number.isFinite(p.startUsd) ? p.startUsd : null;
			const pe = typeof p.endUsd === "number" && Number.isFinite(p.endUsd) ? p.endUsd : null;
			const pd = typeof p.deltaUsd === "number" && Number.isFinite(p.deltaUsd) ? p.deltaUsd : ps !== null && pe !== null ? pe - ps : null;
			prevSegments.push({
				startUsd: ps,
				endUsd: pe,
				deltaUsd: pd,
				...(pd === null ? { incomplete: true } : {}),
				...(pd !== null && pd < 0 ? { anomalous: true } : {}),
			});
		}
	}
	const s = typeof startUsd === "number" && Number.isFinite(startUsd) ? startUsd : null;
	const e = typeof endUsd === "number" && Number.isFinite(endUsd) ? endUsd : null;
	const seg: KeySpendSegment =
		s !== null && e !== null
			? {
					startUsd: s,
					endUsd: e,
					deltaUsd: e - s,
					...(e - s < 0 ? { anomalous: true } : {}),
				}
			: { startUsd: s, endUsd: e, deltaUsd: null, incomplete: true };
	const segments = [...prevSegments, seg];
	const incomplete = segments.some((x) => x.incomplete === true || x.deltaUsd === null);
	const anomalous = segments.some((x) => x.anomalous === true || (x.deltaUsd !== null && x.deltaUsd < 0));
	const deltaUsd = incomplete ? null : segments.reduce((acc, x) => acc + (x.deltaUsd ?? 0), 0);
	return {
		segments,
		deltaUsd,
		incomplete,
		anomalous,
		startUsd: segments[0]?.startUsd ?? null,
		endUsd: segments.at(-1)?.endUsd ?? null,
	};
}

export interface InterruptedAttempt {
	arm: string;
	session: string;
	archivedTo: string;
	partialCostUsd: number;
	chargedUsd: number;
	archivedAt: string;
}

/**
 * Determine the budget charge for a settled unit. When OpenRouter generation billing is incomplete,
 * fails closed by charging `max(costUsd, piCostUsd, reservedUsd)` and marking the billing unresolved
 * so a capped run never continues admitting work with `$0` recorded spend.
 */
export function settledUnitBudgetCharge(
	unit: UnitResult,
	reservedUsd: number,
): { chargeUsd: number; unresolved: boolean; reason?: string } {
	const billed = unit.totals.billing;
	const cost = Number.isFinite(unit.totals.costUsd) && unit.totals.costUsd > 0 ? unit.totals.costUsd : 0;
	const piCost = Number.isFinite(unit.totals.piCostUsd) && unit.totals.piCostUsd > 0 ? unit.totals.piCostUsd : 0;
	const res = Number.isFinite(reservedUsd) && reservedUsd > 0 ? reservedUsd : 0;
	if (billed && !billed.complete) {
		const noIdCount = Math.max(0, billed.requests - billed.withGenerationId);
		const detail =
			billed.missing.length > 0
				? `${billed.missing.length} of ${billed.withGenerationId} generation(s) missing`
				: `${noIdCount} request(s) without generation ID`;
		return {
			chargeUsd: Math.max(cost, piCost, res),
			unresolved: true,
			reason: `billing incomplete for ${unit.arm}/${unit.session} (${detail}); refusing to admit further units under spend cap`,
		};
	}
	if (billed && billed.requests > billed.withGenerationId && piCost > cost) {
		return {
			chargeUsd: Math.max(cost, piCost),
			unresolved: false,
		};
	}
	return { chargeUsd: cost, unresolved: false };
}

/** Extract any recorded partial cost from an interrupted unit directory lacking `result.json`. */
function partialUnitCostUsd(unitDir: string): number {
	let best = 0;
	const billingPath = join(unitDir, "billing.json");
	if (existsSync(billingPath)) {
		try {
			const b = readJson<{ billedUsd?: number }>(billingPath);
			if (typeof b.billedUsd === "number" && Number.isFinite(b.billedUsd) && b.billedUsd > best) best = b.billedUsd;
		} catch {
			// ignore corrupt partial billing file
		}
	}
	const sessionsDir = join(unitDir, "sessions");
	if (existsSync(sessionsDir)) {
		try {
			let sessionCost = 0;
			for (const name of readdirSync(sessionsDir)) {
				if (!name.endsWith(".jsonl")) continue;
				const { entries } = parseJsonlSafe<{ message?: { usage?: { cost?: { total?: number } | number } } }>(
					readFileSync(join(sessionsDir, name), "utf8"),
				);
				for (const e of entries) {
					const c = e.message?.usage?.cost;
					const v = typeof c === "number" ? c : typeof c?.total === "number" ? c.total : 0;
					if (Number.isFinite(v) && v > 0) sessionCost += v;
				}
			}
			if (sessionCost > best) best = sessionCost;
		} catch {
			// ignore unreadable partial session
		}
	}
	return best;
}

/**
 * Reconciles completed, previously archived, and newly interrupted unit directories before resuming a run:
 * - completed units (`result.json`) are charged via `settledUnitBudgetCharge`;
 * - previously archived attempts (`previousAttempts` from `run.json` and any additional folders under
 *   `interrupted-attempts/`) are replayed into `SpendBudget` on EVERY resume so earlier interrupted spend
 *   is never forgotten across repeat resumes;
 * - newly discovered partial unit directories lacking `result.json` are archived to `interrupted-attempts/`
 *   (never deleted) and conservatively charged `max(partialCostUsd, reserveFor(arm, session))`;
 * - if prior recorded `keySpendDeltaUsd` exceeds the sum of accounted charges, the excess is also charged.
 */
export function reconcileInterruptedUnits(
	runDir: string,
	order: Array<{ arm: ArmConfig; session: Session }>,
	opts: {
		budget: SpendBudget;
		reserveFor: (arm: ArmConfig, session: Session) => number;
		keySpendDeltaUsd?: number;
		previousAttempts?: InterruptedAttempt[];
	},
): InterruptedAttempt[] {
	const archived: InterruptedAttempt[] = [];
	const accountedArchives = new Set<string>();
	const jobByKey = new Map(order.map((j) => [`${j.arm.id}/${j.session.id}`, j] as const));

	// 1. Replay all previously recorded archived attempts from run.json.
	for (const prev of opts.previousAttempts ?? []) {
		if (!prev || typeof prev !== "object") continue;
		const rel = typeof prev.archivedTo === "string" ? prev.archivedTo : "";
		if (rel) accountedArchives.add(rel);
		const charged = typeof prev.chargedUsd === "number" && Number.isFinite(prev.chargedUsd) && prev.chargedUsd > 0 ? prev.chargedUsd : 0;
		if (charged > 0) opts.budget.recordResumed(charged, { armId: prev.arm });
	}

	// 2. Also replay any archived attempt directory on disk under interrupted-attempts/ not listed in previousAttempts.
	const archiveRoot = join(runDir, "interrupted-attempts");
	if (existsSync(archiveRoot)) {
		for (const name of readdirSync(archiveRoot).sort()) {
			const rel = join("interrupted-attempts", name);
			if (accountedArchives.has(rel)) continue;
			const full = join(archiveRoot, name);
			let isDir = false;
			try {
				isDir = statSync(full).isDirectory();
			} catch {
				continue;
			}
			if (!isDir) continue;
			accountedArchives.add(rel);
			const parts = name.split("__");
			const armId = parts[0];
			const sessId = parts[1];
			const matchedJob = armId && sessId ? jobByKey.get(`${armId}/${sessId}`) : undefined;
			const partialCostUsd = partialUnitCostUsd(full);
			const res = matchedJob ? opts.reserveFor(matchedJob.arm, matchedJob.session) : 0;
			const chargedUsd = Math.max(partialCostUsd, res);
			if (chargedUsd > 0) opts.budget.recordResumed(chargedUsd, { armId });
		}
	}

	// 3. Account completed units and archive any newly discovered partial unit directories.
	const stamp = nowIso().replace(/[:.]/g, "-");
	for (const job of order) {
		const unitDir = join(runDir, "units", job.arm.id, job.session.id);
		const resultPath = join(unitDir, "result.json");
		const res = opts.reserveFor(job.arm, job.session);
		if (existsSync(resultPath)) {
			const prev = readJson<UnitResult>(resultPath);
			const settled = settledUnitBudgetCharge(prev, res);
			opts.budget.recordResumed(settled.chargeUsd, {
				armId: job.arm.id,
				unresolved: settled.unresolved,
				reason: settled.reason,
			});
			continue;
		}
		if (existsSync(unitDir) && readdirSync(unitDir).length > 0) {
			const partialCostUsd = partialUnitCostUsd(unitDir);
			const chargedUsd = Math.max(partialCostUsd, res);
			mkdirSync(archiveRoot, { recursive: true });
			let destName = `${job.arm.id}__${job.session.id}__${stamp}`;
			let suffix = 1;
			while (existsSync(join(archiveRoot, destName))) {
				destName = `${job.arm.id}__${job.session.id}__${stamp}-${suffix++}`;
			}
			const dest = join(archiveRoot, destName);
			renameSync(unitDir, dest);
			opts.budget.recordResumed(chargedUsd, { armId: job.arm.id });
			archived.push({
				arm: job.arm.id,
				session: job.session.id,
				archivedTo: relative(runDir, dest),
				partialCostUsd,
				chargedUsd,
				archivedAt: nowIso(),
			});
		}
	}
	if (opts.keySpendDeltaUsd !== undefined && Number.isFinite(opts.keySpendDeltaUsd) && opts.keySpendDeltaUsd > opts.budget.spent) {
		opts.budget.recordResumed(opts.keySpendDeltaUsd - opts.budget.spent);
	}
	return archived;
}

/**
 * Worker-shared spend budget with pre-unit upper-bound reservations, unresolved-billing hold,
 * and strict resume-time cap enforcement. Never admits a unit whose reservation exceeds remaining budget.
 */
export class SpendBudget {
	readonly maxSpendUsd: number | undefined;
	private readonly initialReserveUsd: number;
	private spentUsd = 0;
	private completedCount = 0;
	private nextId = 1;
	private readonly active = new Map<number, number>();
	private readonly armMaxObserved = new Map<string, number>();
	private unresolvedBillingReason: string | undefined;
	private waiters: Array<() => void> = [];

	constructor(maxSpendUsd: number | undefined, initialReserveUsd = 0.25) {
		if (maxSpendUsd !== undefined && (!Number.isFinite(maxSpendUsd) || maxSpendUsd < 0)) {
			throw new Error(`maxSpendUsd must be a finite number >= 0 (got ${String(maxSpendUsd)})`);
		}
		this.maxSpendUsd = maxSpendUsd;
		this.initialReserveUsd = Math.max(0, initialReserveUsd);
	}

	/** Current settled spend (resumed + completed + conservative unresolved charges). */
	get spent(): number {
		return this.spentUsd;
	}

	/** Sum of active pre-unit reservations held by in-flight workers. */
	get reserved(): number {
		let total = 0;
		for (const v of this.active.values()) total += v;
		return total;
	}

	/** Non-undefined reason when a settled unit had unresolved/incomplete billing under a spend cap. */
	get unresolvedReason(): string | undefined {
		return this.unresolvedBillingReason;
	}

	/** Current per-unit reservation estimate: running mean once any unit has settled, else initialReserveUsd. */
	estimatePerUnit(): number {
		return this.completedCount > 0 ? this.spentUsd / this.completedCount : this.initialReserveUsd;
	}

	/** Reservation for a specific unit/arm: uses explicit upper bound (and observed arm maximum) when provided. */
	reservationFor(reserveOverrideUsd?: number, armId?: string): number {
		const armMax = armId ? (this.armMaxObserved.get(armId) ?? 0) : 0;
		if (reserveOverrideUsd !== undefined && Number.isFinite(reserveOverrideUsd) && reserveOverrideUsd >= 0) {
			return Math.max(reserveOverrideUsd, armMax);
		}
		return Math.max(this.estimatePerUnit(), armMax);
	}

	/** Account for a resumed unit's already-incurred cost before workers launch new units. */
	recordResumed(costUsd: number, opts?: { armId?: string; unresolved?: boolean; reason?: string }): void {
		const c = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
		this.spentUsd += c;
		if (c > 0) {
			this.completedCount++;
			if (opts?.armId) {
				this.armMaxObserved.set(opts.armId, Math.max(this.armMaxObserved.get(opts.armId) ?? 0, c));
			}
		}
		if (opts?.unresolved && this.maxSpendUsd !== undefined) {
			this.unresolvedBillingReason ??= opts.reason ?? "unresolved billing on resumed unit";
		}
	}

	/** Non-undefined reason when settled spend already reached or exceeded maxSpendUsd. */
	capReason(): string | undefined {
		if (this.maxSpendUsd === undefined) return undefined;
		if (this.spentUsd >= this.maxSpendUsd) {
			return `spend cap reached ($${this.spentUsd.toFixed(4)} >= $${this.maxSpendUsd.toFixed(2)}); no further unit was started`;
		}
		return undefined;
	}

	/** Reserve budget before launching a new unit; fails closed if unresolved billing is active or spent + reserved + estimate exceeds maxSpendUsd. */
	tryReserve(reserveOverrideUsd?: number, armId?: string): { ok: true; id: number; amount: number } | { ok: false; reason: string } {
		if (this.maxSpendUsd !== undefined && this.unresolvedBillingReason) {
			return { ok: false, reason: this.unresolvedBillingReason };
		}
		const already = this.capReason();
		if (already) return { ok: false, reason: already };
		const estimate = this.reservationFor(reserveOverrideUsd, armId);
		if (this.maxSpendUsd !== undefined) {
			const projected = this.spentUsd + this.reserved + estimate;
			if (projected > this.maxSpendUsd + 1e-12) {
				return {
					ok: false,
					reason: `spend cap reservation reached ($${this.spentUsd.toFixed(4)} spent + $${this.reserved.toFixed(4)} reserved + $${estimate.toFixed(4)} est > $${this.maxSpendUsd.toFixed(2)}); no further unit was started`,
				};
			}
		}
		const id = this.nextId++;
		this.active.set(id, estimate);
		return { ok: true, id, amount: estimate };
	}

	/** Wait until any active reservation settles (release or cancel). Resolves immediately if none are active. */
	waitForSettlement(): Promise<void> {
		if (this.active.size === 0) return Promise.resolve();
		return new Promise((resolve) => {
			this.waiters.push(resolve);
		});
	}

	private notifyWaiters(): void {
		if (!this.waiters.length) return;
		const list = this.waiters;
		this.waiters = [];
		for (const fn of list) fn();
	}

	/** Cancel a reservation after an unhandled unit error without polluting completedCount or running mean. */
	cancel(id: number): void {
		if (!this.active.delete(id)) return;
		this.notifyWaiters();
	}

	/** Release a worker's reservation and record actual (or conservative unresolved) unit spend (no-op if id is not active). */
	release(id: number, actualCostUsd: number, opts?: { armId?: string; unresolved?: boolean; reason?: string }): void {
		if (!this.active.delete(id)) return;
		const c = Number.isFinite(actualCostUsd) && actualCostUsd > 0 ? actualCostUsd : 0;
		this.spentUsd += c;
		if (c > 0) {
			this.completedCount++;
			if (opts?.armId) {
				this.armMaxObserved.set(opts.armId, Math.max(this.armMaxObserved.get(opts.armId) ?? 0, c));
			}
		}
		if (opts?.unresolved && this.maxSpendUsd !== undefined) {
			this.unresolvedBillingReason ??= opts.reason ?? "unresolved billing on settled unit";
		}
		this.notifyWaiters();
	}
}

/** Everything a paid resume must find as it was (review R7). */
export interface RunPins {
	profileSha256: string;
	benchCommit?: string;
	decisionSha256: string;
	modelsSha256: string;
	armsSha256: string;
	tasksetSha256: string;
	agents: Record<string, { commit: string; tree: string | null }>;
	engineSha256: string | null;
	isolation: string;
	orderSeed: string;
	sessions: string[];
	armOrder: string[];
}

/**
 * Whether a resume is checked as a paid run's (review minor on fixes-2): when the run was paid as run.json records it
 * (`paid.paid`, or the profile's flag in a run.json from before fixes-2), or is paid now. A run that started paid stays
 * paid, whatever the models file or the environment say at the resume.
 */
export function resumedAsPaid(previous: Record<string, unknown>, paidNow: boolean): boolean {
	const was = (previous.paid as { paid?: boolean } | undefined)?.paid ?? (previous.profile as { paid?: boolean } | undefined)?.paid;
	return was === true || paidNow;
}

/**
 * Review R7: what differs between the pins a run started with (run.json's `pins`) and the ones a resume would run
 * under. A run.json without `pins` (from before fixes-2) cannot be checked, so a paid resume of it is refused too.
 */
export function resumeProblems(previous: Record<string, unknown>, now: RunPins): string[] {
	const was = previous.pins as RunPins | undefined;
	if (!was) return ["run.json records no pins (a run from before fixes-2): a paid run is never resumed unchecked"];
	const out: string[] = [];
	const same = (what: string, a: unknown, b: unknown) => {
		if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`${what}: ${JSON.stringify(a)} at the start, ${JSON.stringify(b)} now`);
	};
	for (const k of ["profileSha256", "benchCommit", "decisionSha256", "modelsSha256", "armsSha256", "tasksetSha256", "engineSha256", "isolation", "orderSeed", "sessions", "armOrder"] as const) same(k, was[k], now[k]);
	for (const n of new Set([...Object.keys(was.agents ?? {}), ...Object.keys(now.agents)])) {
		same(`agent ${n} commit`, was.agents?.[n]?.commit, now.agents[n]?.commit);
		same(`agent ${n} build tree sha256`, was.agents?.[n]?.tree, now.agents[n]?.tree);
	}
	return out;
}

function gitUntracked(dir: string): number | null {
	try {
		const out = safeGit(dir, ["status", "--porcelain", "--untracked-files=normal"]);
		return out.split("\n").filter((l) => l.startsWith("??")).length;
	} catch {
		return null;
	}
}

/**
 * What the scratch folder holds from an earlier run (review question 6): every entry other than this run's own
 * folder, and this run's folder too unless it is being resumed. Units of an earlier run left there (repos with
 * planted values, tmp files) can be read by a later unit's agent, so a run does not start over them.
 */
export function scratchLeftovers(scratchRoot: string, runName: string, resume: boolean): string[] {
	if (!existsSync(scratchRoot)) return [];
	return readdirSync(scratchRoot)
		.filter((e) => e !== runName || (!resume && readdirSync(join(scratchRoot, e)).length > 0))
		.sort();
}

/** Canonicalize a path even when its leaf directories do not exist yet, so symlinks in any parent are resolved. */
export function canonicalPath(p: string): string {
	let cur = resolve(p);
	const tail: string[] = [];
	while (true) {
		try {
			const real = realpathSync(cur);
			return tail.length ? join(real, ...tail.reverse()) : real;
		} catch {
			const parent = dirname(cur);
			if (parent === cur) return tail.length ? join(cur, ...tail.reverse()) : cur;
			tail.push(basename(cur));
			cur = parent;
		}
	}
}
