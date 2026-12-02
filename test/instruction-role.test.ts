/**
 * 0.9.0: the instruction role. Every model in every model file sets compat.supportsDeveloperRole false, so every
 * arm sends the system prompt as `system` whatever its Pi version (v1.5.1 detects OpenRouter reasoning models as
 * developer-role ones; v1.6.0 does not). That each build honours the flag is checked on the builds themselves, which
 * the suite doesn't have: scripts/gate-prepin.mjs, "the request body".
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const CONFIGS = join(import.meta.dirname, "../configs");

function modelFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...modelFiles(full));
		else if (/^models\..*\.json$/.test(entry.name)) out.push(full);
	}
	return out.sort();
}

test("instruction role: every model of every model file sets compat.supportsDeveloperRole false", () => {
	const files = modelFiles(CONFIGS);
	assert.ok(files.length >= 18, `${files.length} model files`);
	assert.ok(files.some((f) => f.endsWith("/models.openrouter-deepseek-pearl-research-fp8.json")), "the Pearl model file");
	for (const f of files) {
		const m = JSON.parse(readFileSync(f, "utf8")) as { piModelsJson: { providers: Record<string, { models: Array<{ id: string; compat?: Record<string, unknown> }> }> } };
		for (const [p, prov] of Object.entries(m.piModelsJson.providers))
			for (const x of prov.models) assert.equal(x.compat?.supportsDeveloperRole, false, `${f}: ${p}/${x.id}`);
	}
});
