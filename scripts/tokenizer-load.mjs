// Runs inside the unit's sandbox (src/tokenizer-check.ts startCheck), offline: loads the gate model's tokenizer the way
// the candidate's engine does, through the build's own classifier, table and file loader in "local" mode (bundled and
// cached files only, never a request), then builds the tokenizer with the build's own library and counts a text.
// Prints one JSON line: { entry, path: "exact", bytes, tokens } or { path: "fallback", reason }.
//
//   node scripts/tokenizer-load.mjs <agent build> <agent dir> <model id>
//
// UNTIL THE ENGINE COUNTS (in part): until the candidate's engine has its counting entry, this loads through the parts it will use
// (classify.ts, table.ts, download.ts and @huggingface/tokenizers); then it should call that entry instead.
import { join } from "node:path";

const [build, agentDir, model] = process.argv.slice(2);
const tk = join(build, ".pi/extensions/penpi/engine/tokenizers");
const { classifyModel } = await import(join(tk, "classify.ts"));
const { tokenizerEntry } = await import(join(tk, "table.ts"));
const { TokenizerFiles, tokenizerCacheDir } = await import(join(tk, "download.ts"));
const out = (x) => {
	console.log(JSON.stringify(x));
	process.exit(x.path === "exact" ? 0 : 1);
};
const c = classifyModel(model);
if (c.status !== "exact") out({ path: "fallback", reason: `the model is ${c.status} (${c.reason ?? c.entry ?? ""})` });
const entry = tokenizerEntry(c.entry);
const files = new TokenizerFiles({ dir: tokenizerCacheDir(agentDir), mode: "local", fetch: () => Promise.reject(new Error("no request may be made")) });
const f = await files.file(entry);
if ("fallback" in f) out({ path: "fallback", reason: f.fallback, entry: entry.id });
if ("bundled" in f) out({ path: "exact", entry: entry.id, bundled: true });
const { Tokenizer } = await import(join(build, "node_modules/@huggingface/tokenizers/dist/tokenizers.mjs"));
const json = JSON.parse(new TextDecoder().decode(f.bytes));
const tok = new Tokenizer(json, {});
const tokens = tok.encode("The bench counts this sentence with DeepSeek's own tokenizer.", { add_special_tokens: false }).ids.length;
out({ path: tokens > 0 ? "exact" : "fallback", entry: entry.id, bytes: f.bytes.length, tokens });
