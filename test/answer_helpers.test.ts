import assert from "node:assert/strict";
import { test } from "node:test";
import { errorHint } from "../src/error_hints.ts";
import { codeBlocks, joinCode } from "../src/markdown_blocks.ts";
import { estimateTokens, formatTokens, tokenSuffix } from "../src/token_estimate.ts";

const hints = { modelKey: "Alt+M", thinkingKey: "Alt+Y" };

test("error hints: the known kinds get one line of advice that names the fix", () => {
	const image = errorHint("400 image_url is not supported by this model", hints);
	assert.match(image ?? "", /may not accept images.*Alt\+M/);
	assert.match(errorHint("Invalid image media_type", hints) ?? "", /images/);
	assert.match(errorHint("This model does not support vision input", hints) ?? "", /images/);
	assert.match(errorHint("context_length_exceeded: prompt is too long", hints) ?? "", /too long.*Tab/);
	assert.match(errorHint("429 Too Many Requests", hints) ?? "", /Rate limit.*Alt\+M/);
	assert.match(errorHint("Error code: 401 - invalid api key", hints) ?? "", /Credentials/);
	assert.match(errorHint("fetch failed: ECONNREFUSED", hints) ?? "", /Network/);
	assert.match(errorHint("529 overloaded_error", hints) ?? "", /having trouble/);
	assert.match(errorHint("reasoning.effort: does not support xhigh", hints) ?? "", /thinking level.*Alt\+Y/, "names the configured key, not a hard-coded one");
});

test("error hints: anything else gets none, and a word alone is not a pattern", () => {
	assert.equal(errorHint("Unexpected token < in JSON at position 0", hints), undefined);
	assert.equal(errorHint("the image was rendered", hints), undefined, "'image' without a failure word is not an image error");
	assert.equal(errorHint("", hints), undefined);
});

test("codeBlocks: fenced blocks with their language, closed or not, in order; nothing else", () => {
	const answer = "Sure:\n```ts\nconst a = 1;\nconst b = 2;\n```\nThen run:\n~~~~bash\nnpm test\n~~~~\nAnd an unclosed one:\n```\nleft open\nstill code\n";
	assert.deepEqual(codeBlocks(answer), [
		{ language: "ts", code: "const a = 1;\nconst b = 2;" },
		{ language: "bash", code: "npm test" },
		{ code: "left open\nstill code" },
	]);
	assert.deepEqual(codeBlocks("No code here, just `inline` and    indented text."), []);
	assert.deepEqual(codeBlocks("```py\nx = 1\n```"), [{ language: "py", code: "x = 1" }]);
	assert.equal(joinCode(codeBlocks(answer)), "const a = 1;\nconst b = 2;\n\nnpm test\n\nleft open\nstill code");
	// A shorter closing fence does not close a longer opening one.
	assert.deepEqual(codeBlocks("````\n```\nstill inside\n````"), [{ code: "```\nstill inside" }]);
});

test("estimateTokens: four characters per token for Latin text, one per character for wide scripts", () => {
	assert.equal(estimateTokens(""), 0);
	assert.equal(estimateTokens("a".repeat(40)), 10);
	assert.equal(estimateTokens("失败".repeat(10)), 20);
	assert.equal(estimateTokens("x"), 1, "never zero for non-empty text");
	assert.equal(estimateTokens("テスト"), 3);
});

test("formatTokens / tokenSuffix: exact below a thousand, then k and M, always with the tilde", () => {
	assert.equal(formatTokens(0), "~0");
	assert.equal(formatTokens(340), "~340");
	assert.equal(formatTokens(1000), "~1k");
	assert.equal(formatTokens(1234), "~1.2k");
	assert.equal(formatTokens(9999), "~10k");
	assert.equal(formatTokens(123_456), "~123k");
	assert.equal(formatTokens(2_500_000), "~3M");
	assert.equal(tokenSuffix(0), "");
	assert.equal(tokenSuffix(1234), " (~1.2k tokens)");
});
