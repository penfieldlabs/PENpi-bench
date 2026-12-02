/** The external review of fixes-4 (PR #1 at fab913a): the proxy's body check as an allowlist in Pi's own form (attacks: attacks.test.ts). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BODY_FIELDS, refusal } from "../src/proxy.ts";

const req = { method: "POST", url: "/chat/completions", authorization: "Bearer p" };
const glm = { placeholder: "p", models: [{ model: "z-ai/glm-5.3-flash", pin: "streamlake/fp8" }] };

test("fixes-5: what Pi 1.4.0's own request builder sends for the bench's GLM models passes, with tools, thinking off, minimal and high", () => {
	// Bodies from Pi's builder itself (scripts/pi-request-bodies.mjs on the v1.4.0 build, configs/models.openrouter-glm.json).
	const bodies = JSON.parse(readFileSync(new URL("fixtures/pi-1.4.0-request-bodies.json", import.meta.url), "utf8")) as Array<{ provider: string; reasoning: string; body: string }>;
	assert.deepEqual(bodies.map((b) => `${b.provider} ${b.reasoning}`), ["glm-200k off", "glm-200k minimal", "glm-200k high", "glm-1m off", "glm-1m minimal", "glm-1m high"]);
	for (const b of bodies) {
		const json = JSON.parse(b.body);
		assert.ok(json.tools?.length && json.messages.some((m: { tool_calls?: unknown }) => m.tool_calls), `${b.provider} ${b.reasoning}: a tool and a tool call`);
		assert.equal(refusal(req, Buffer.from(b.body, "utf8"), glm), undefined, `${b.provider} ${b.reasoning}`);
	}
	assert.ok(bodies.some((b) => "reasoning_effort" in JSON.parse(b.body)) && bodies.some((b) => !("reasoning_effort" in JSON.parse(b.body))));
});

test("fixes-5: a body not in Pi's form, or with a field Pi's builder does not send, is refused", () => {
	const ok = { model: "z-ai/glm-5.3-flash", messages: [{ role: "user", content: "café" }], provider: { order: ["streamlake/fp8"], allow_fallbacks: false } };
	const why = (text: string) => refusal(req, Buffer.from(text, "utf8"), glm);
	assert.equal(why(JSON.stringify(ok)), undefined);
	const form = /not in the form Pi sends/;
	assert.match(why(JSON.stringify(ok, null, 1)) ?? "", form);
	assert.match(why(JSON.stringify(ok).replace("é", "\\u00e9")) ?? "", form);
	assert.match(why(`${JSON.stringify(ok)}\n`) ?? "", form);
	assert.match(why(`﻿${JSON.stringify(ok)}`) ?? "", /not JSON|not in the form/);
	assert.match(why(JSON.stringify(ok).replace('"messages"', '"model":"openai/gpt-5","messages"')) ?? "", form);
	assert.match(refusal(req, Buffer.concat([Buffer.from(JSON.stringify(ok).slice(0, -1)), Buffer.from([0xff]), Buffer.from("}")]), glm) ?? "", /not JSON|not in the form/);
	for (const field of ["models", "route", "plugins", "transforms", "preset", "providerOptions", "x_added_later"]) {
		assert.ok(!BODY_FIELDS.has(field), field);
		assert.match(why(JSON.stringify({ ...ok, [field]: 1 })) ?? "", new RegExp(`carries "${field}", not a field Pi's request builder sends`));
	}
});
