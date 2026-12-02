/** The provider pin as far as it could be checked (review minor 4). Run: node --test test/ */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { providerPinCheck } from "../src/summarize.ts";
import type { UnitResult } from "../src/unit.ts";

test("providerPinCheck counts checked generations and the ones never returned", () => {
	const dir = mkdtempSync(join(tmpdir(), "pin-"));
	try {
		const units = ["s01", "s02", "s03"].map((session) => ({ arm: "stock", session }) as UnitResult);
		const bill = (session: string, b: Record<string, unknown>) => {
			mkdirSync(join(dir, "units", "stock", session), { recursive: true });
			writeFileSync(join(dir, "units", "stock", session, "billing.json"), JSON.stringify({ expectedProvider: "StreamLake", ...b }));
		};
		bill("s01", { withGenerationId: 10, missing: [], offPin: [], providers: { StreamLake: 10 } });
		bill("s02", { withGenerationId: 8, missing: ["g1", "g2"], offPin: [], providers: { StreamLake: 6 } });
		// s03 has no billing record
		const r = providerPinCheck(dir, units);
		assert.deepEqual(r, { units: 3, withBilling: 2, generationIds: 18, checked: 16, offPin: 0, notFound: 2, noProvider: 0, unitsNotFound: ["s02"], providers: { StreamLake: 16 }, endpoints: {}, expectedProvider: "StreamLake" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
