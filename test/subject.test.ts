import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import {
	assembleMessages,
	buildBackground,
	passageBlock,
	scanTranscript,
	systemPromptFor,
	type BranchEntry,
	type Exchange,
	type Subject,
} from "../src/context_builder.ts";
import { defaultSubject, pastedSubject, subjectOptions } from "../src/subject.ts";

const say = (role: string, text: string): BranchEntry => ({ type: "message", message: { role, content: [{ type: "text", text }] } as Message });
const tool = (toolName: string, text: string): BranchEntry => ({
	type: "message",
	message: { role: "toolResult", toolCallId: "c1", toolName, content: [{ type: "text", text }], isError: false },
});

const ANSWER = "The fix is to retry the request after refreshing the token.";
const OUTPUT = "$ npm test\nFAIL test/a.ts\n  Error: expected 1 to be 2";
const entries = [say("user", "why did the build fail?"), say("assistant", "Looking into it."), say("assistant", ANSWER), tool("bash", OUTPUT)];
const turns = scanTranscript(entries);

// ---------- scanTranscript ----------

test("scanTranscript: user, assistant and tool output in order; thinking and tool calls skipped", () => {
	assert.deepEqual(turns.map((turn) => [turn.at, turn.role]), [[0, "user"], [1, "assistant"], [2, "assistant"], [3, "toolResult"]]);
	assert.equal(turns[3].toolName, "bash");
	const rich: BranchEntry = {
		type: "message",
		message: {
			role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "toolCall", id: "t", name: "read", arguments: {} }, { type: "text", text: "done" }],
		},
	};
	assert.deepEqual(scanTranscript([rich]).map((turn) => turn.text), ["done"]);
	assert.deepEqual(scanTranscript([{ type: "compaction" }, say("user", "   ")]), [], "other records and blank text are left out");
});

// ---------- subjectOptions ----------

test("subjects: a selection inside a message offers the selection, the whole message, the last answer and the last tool output", () => {
	const selection = "refreshing the token";
	const options = subjectOptions(turns, selection);
	// The selection is from the last answer, so "whole message" and "last answer" are the same text: offered once.
	assert.deepEqual(options.map((option) => option.kind), ["selection", "message", "last-tool"]);
	assert.equal(options[0].text, selection);
	assert.equal(options[1].text, ANSWER, "the whole message the selection is from");
	assert.equal(options[1].at, 2);
	assert.equal(options[2].text, OUTPUT);
	assert.equal(options[2].toolName, "bash");
	// From an earlier message, all four are distinct.
	const earlier = subjectOptions(turns, "Looking into it");
	assert.deepEqual(earlier.map((option) => option.kind), ["selection", "message", "last-answer", "last-tool"]);
});

test("subjects: the whole last answer selected is not offered twice; the default without a selection is the last answer", () => {
	const options = subjectOptions(turns, ANSWER);
	assert.deepEqual(options.map((option) => option.kind), ["selection", "last-tool"], "message and last-answer equal the selection");
	assert.equal(defaultSubject(turns)?.kind, "last-answer");
	assert.equal(defaultSubject([]), undefined);
	assert.deepEqual(subjectOptions([], "some text").map((option) => option.kind), ["selection"], "a selection alone is still a subject");
});

test("subjects: a selection too short to locate skips the whole-message option; a tool output is found from the end", () => {
	const options = subjectOptions(turns, "hm");
	assert.deepEqual(options.map((option) => option.kind), ["selection", "last-answer", "last-tool"]);
	const two = scanTranscript([tool("grep", "first"), tool("bash", "second")]);
	assert.deepEqual(subjectOptions(two, "").map((option) => option.text), ["second"], "the newest tool output, and nothing else to offer");
	assert.equal(pastedSubject("x").kind, "pasted");
});

test("subjects: an enormous tool output is cut to a size a request can carry", () => {
	const big = scanTranscript([tool("bash", "x".repeat(20_000))]);
	const [lastTool] = subjectOptions(big, "");
	assert.ok(lastTool.text.startsWith("xxxx"));
	assert.ok(lastTool.text.endsWith("… (truncated)"));
	assert.ok(lastTool.text.length < 16_100);
});

// ---------- passage / prompt ----------

test("passageBlock: a selection keeps the plain tag, the other kinds say what they are", () => {
	assert.equal(passageBlock("plain"), "<selection>\nplain\n</selection>");
	assert.equal(passageBlock({ kind: "last-answer", text: ANSWER }), `<selection source="last answer">\n${ANSWER}\n</selection>`);
	assert.equal(passageBlock({ kind: "last-tool", text: OUTPUT, toolName: "bash" }), `<selection source="last tool result: bash">\n${OUTPUT}\n</selection>`);
});

test("systemPromptFor: every transcript kind is framed as a conversation, pasted text is not, image and tool rules ride along", () => {
	const lastTool = systemPromptFor({ subject: { kind: "last-tool", text: OUTPUT }, tools: false, image: true });
	assert.match(lastTool, /output of the assistant's most recent tool call/);
	assert.match(lastTool, /<context>/);
	assert.doesNotMatch(lastTool, /rendered terminal screen/, "source text is not a screen copy");
	assert.match(lastTool, /attach images/);
	const selection = systemPromptFor({ subject: { kind: "selection", text: "x" }, tools: true, image: false });
	assert.match(selection, /rendered terminal screen/);
	assert.match(selection, /read-only tools/);
	const pasted = systemPromptFor({ subject: pastedSubject("x"), tools: false, image: false });
	assert.match(pasted, /pasted a passage/);
	assert.doesNotMatch(pasted, /<context>/);
	assert.match(systemPromptFor({ subject: "x", hasBackground: false, tools: false, image: false }), /pasted a passage/, "a selection with no conversation behind it reads as pasted");
	assert.equal(systemPromptFor({ hasBackground: true, tools: false, image: false }), systemPromptFor({ subject: { kind: "selection", text: "" }, tools: false, image: false }));
});

// ---------- background and assembly across a subject change ----------

test("buildBackground: the subject's own message is not repeated in the background; a tool output never is", () => {
	const full = buildBackground({ selection: "", entries, recentCount: 3 });
	assert.match(full.contextBlock, /\[assistant\]\nThe fix is to retry/);
	assert.doesNotMatch(full.contextBlock, /npm test/);
	const without = buildBackground({ selection: ANSWER, entries, recentCount: 3, excludeAt: 2 });
	assert.doesNotMatch(without.contextBlock, /The fix is to retry/);
	assert.match(without.contextBlock, /Looking into it/);
	assert.doesNotMatch(without.contextBlock, /selected passage/, "the subject's message is not in the background at all, so nothing is tagged");
	assert.match(buildBackground({ selection: ANSWER, entries, recentCount: 3 }).contextBlock, /\[assistant · the selected passage is from this message\]/, "a selection still tags its owner");
});

test("assembleMessages: a follow-up about another subject carries that passage itself; the first message and the earlier turns stay identical", () => {
	const answer = (text: string): Exchange["answer"] => ({ role: "assistant", content: [{ type: "text", text }], api: "test", provider: "demo", model: "main", timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" });
	const background = { contextBlock: "[user]\nwhy did the build fail?" };
	const lastAnswer: Subject = { kind: "last-answer", text: ANSWER, at: 2 };
	const lastTool: Subject = { kind: "last-tool", text: OUTPUT, at: 3, toolName: "bash" };
	const history: Exchange[] = [{ question: "why?", answer: answer("because"), subject: lastAnswer }];

	const sameSubject = assembleMessages(lastTool, background, history, "and this output?", []);
	const userTexts = (messages: ReturnType<typeof assembleMessages>) => messages.filter((m) => m.role === "user").map((m) => (m.content as Array<{ type: string; text?: string }>).find((part) => part.type === "text")?.text ?? "");
	// First the same subject again: the follow-up is a plain question.
	assert.deepEqual(userTexts(assembleMessages(lastAnswer, background, history, "more?")), [
		`<selection source="last answer">\n${ANSWER}\n</selection>\n\n<context>\n[user]\nwhy did the build fail?\n</context>\n\n<question>\nwhy?\n</question>`,
		"more?",
	]);
	// Then a different subject: the question carries the new passage, the first message is byte-identical.
	const [first, second] = userTexts(sameSubject);
	assert.equal(first, userTexts(assembleMessages(lastAnswer, background, history, "more?"))[0]);
	assert.equal(second, `<selection source="last tool result: bash">\n${OUTPUT}\n</selection>\n\nand this output?`);
	// Two exchanges with different subjects: each change carries its passage, once.
	const longer: Exchange[] = [...history, { question: "and this output?", answer: answer("the test"), subject: lastTool }];
	const texts = userTexts(assembleMessages(lastTool, background, longer, "fix it"));
	assert.equal(texts.length, 3);
	assert.match(texts[1], /<selection source="last tool result: bash">/);
	assert.equal(texts[2], "fix it", "same subject as the exchange before: no passage repeated");
	// A question with no passage (images only) is remembered as such, so the first message is not rewritten later.
	const image = { type: "image" as const, data: "", mimeType: "image/png" };
	// The exchange remembers its images, so the follow-up request still carries them.
	const imageOnly = assembleMessages(null, undefined, [{ question: "(see the attached image)", answer: answer("a screenshot"), subject: null, images: [image] }], "and now?", []);
	assert.deepEqual((imageOnly[0].content as unknown[]).at(-1), image, "the image rides with the first question again");
	assert.match(userTexts(imageOnly)[0], /\[No text selection: the user attached 1 image/);
	assert.doesNotMatch(userTexts(imageOnly)[1], /<selection>/);
});
