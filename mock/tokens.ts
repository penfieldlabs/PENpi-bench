/**
 * Token estimate used by the mock model (and by the cost estimator when no real tokenizer is set
 * up). BPE-like: a letter run costs one token per 16 letters, a digit run one per 2.5 digits, a
 * symbol run one per 5 symbols, a newline run one, a whitespace run one per 4 characters (free when
 * it is a single space before a word).
 *
 * Fitted by grid search on the task set's own filler content (access log, JSONL events, CSV metrics, Markdown
 * API docs, JS source and tests, INI, vendored JS) against the GLM-5.3-Flash tokenizer from Hugging
 * Face (zai-org/GLM-5.3-Flash tokenizer.json, sha256 19e773648cb4...): per-file ratio estimate/real
 * between 0.89 and 1.10. See README "Token counts".
 */
export function estimateTokens(text: string): number {
	let tokens = 0;
	const re = /[A-Za-z]+|[0-9]+|[ \t]+|\n+|[^A-Za-z0-9\s]+/g;
	for (let m = re.exec(text); m; m = re.exec(text)) {
		const s = m[0];
		const c = s.charCodeAt(0);
		if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) tokens += Math.ceil(s.length / 16);
		else if (c >= 48 && c <= 57) tokens += Math.ceil(s.length / 2.5);
		else if (c === 32 || c === 9) tokens += s.length === 1 ? 0 : Math.ceil(s.length / 4);
		else if (c === 10) tokens += 1;
		else tokens += Math.ceil(s.length / 5);
	}
	return tokens;
}
