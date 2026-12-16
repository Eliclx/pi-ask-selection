/**
 * 纯逻辑模块的单测（node:test + strip-types，不依赖 pi 运行时）。
 * 运行：npm test
 */
import assert from "node:assert/strict";
import type { ThemeBg } from "@earendil-works/pi-coding-agent";
import type { Message } from "@earendil-works/pi-ai";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	assembleMessages,
	buildBackground,
	extractText,
	normalizeForMatch,
	textOf,
	wrapFirstQuestion,
	type BranchEntry,
	type Exchange,
} from "../src/context_builder.ts";
import { fitHeight, overlayMaxHeight, overlayWidth, scrollbarThumb, scrollBy, scrollTo, settleScroll } from "../src/overlay_geometry.ts";
import {
	DEFAULT_CONFIG,
	formatModelRef,
	loadConfig,
	mergeConfig,
	parseModelSpec,
	saveConfig,
} from "../src/config.ts";
import { readPastedSelection, readSelection } from "../src/selection.ts";

// ---------- 工具 ----------

function assistantEntry(text: string): BranchEntry {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "thinking", thinking: "..." }, { type: "text", text }],
		},
	};
}

function userEntry(text: string): BranchEntry {
	return { type: "message", message: { role: "user", content: [{ type: "text", text }] } };
}

function fakeAnswer(text: string): Exchange["answer"] {
	return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as unknown as Exchange["answer"];
}

function userText(message: Message): string {
	return (message.content as { text: string }[])[0]?.text ?? "";
}

// ---------- normalizeForMatch ----------

test("normalizeForMatch: 去掉 markdown 标记、框线、全部空白", () => {
	assert.equal(normalizeForMatch("**粗体** `code` # 标题"), "粗体code标题");
	assert.equal(normalizeForMatch("│ const a = 1; │\n╭─────╮"), "consta=1;");
	assert.equal(normalizeForMatch("  多   空\t白\n换行  "), "多空白换行");
});

// ---------- extractText ----------

test("extractText: 只取 text 部分，跳过 thinking / toolcall", () => {
	const message = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "内部" },
			{ type: "text", text: "A" },
			{ type: "toolcall", id: "1", name: "bash", arguments: {} },
			{ type: "text", text: "B" },
		],
	};
	assert.equal(extractText(message as never), "A\nB");
	assert.equal(extractText({ role: "user", content: "纯字符串" } as never), "纯字符串");
});

// ---------- buildBackground ----------

test("buildBackground: 选区能定位到所属消息并打标", () => {
	const entries = [
		userEntry("帮我解释一下 KV Cache"),
		assistantEntry("KV Cache 是把注意力里的 key/value **缓存**下来，避免重复计算。\n第二行。"),
		userEntry("谢谢"),
		assistantEntry("不客气"),
	];
	// 模拟屏幕复制：折行 + 丢了 markdown 符号
	const selection = "KV Cache 是把注意力里的 key/value 缓存下来，避免重\n复计算。";
	const bg = buildBackground({ selection, entries, recentCount: 1 });
	assert.equal(bg.ownerRole, "assistant");
	assert.match(bg.contextBlock, /\[assistant · the selected passage is from this message\]/);
	// recentCount=1 只带最后一条，但所属消息被额外补进来
	assert.match(bg.contextBlock, /\[assistant\]\n不客气/);
	assert.ok(bg.contextBlock.indexOf("the selected passage is from this message") < bg.contextBlock.indexOf("不客气"), "the owner message comes first");
});

test("buildBackground: 选区太短不定位，只带最近 N 条", () => {
	const entries = [userEntry("A"), assistantEntry("B"), userEntry("C"), assistantEntry("D")];
	const bg = buildBackground({ selection: "D", entries, recentCount: 2 });
	assert.equal(bg.ownerRole, undefined);
	assert.equal(bg.contextBlock, "[user]\nC\n\n[assistant]\nD");
});

test("buildBackground: 超长消息被截断", () => {
	const entries = [assistantEntry("x".repeat(5000))];
	const bg = buildBackground({ selection: "x".repeat(30), entries, recentCount: 3 });
	assert.match(bg.contextBlock, /… \(truncated\)$/);
	assert.ok(bg.contextBlock.length < 5000, "the body is cut to the character cap");
});

test("buildBackground: 非 message 记录与空文本被忽略", () => {
	const entries: BranchEntry[] = [
		{ type: "compaction" },
		{ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "t" }] } },
		{ type: "message", message: { role: "tool_result", content: [] } },
		userEntry("有效"),
	];
	const bg = buildBackground({ selection: "zzz", entries, recentCount: 5 });
	assert.equal(bg.contextBlock, "[user]\n有效");
});

// ---------- assembleMessages / wrapFirstQuestion ----------

test("assembleMessages: 首条含选区+背景+问题；多轮时首条不变、追问追加在后", () => {
	const selection = "片段";
	const bg = { contextBlock: "[assistant]\n背景" };
	const first = assembleMessages(selection, bg, [], "第一问");
	assert.equal(first.length, 1);
	assert.equal(userText(first[0]), wrapFirstQuestion(selection, bg, "第一问"));
	assert.match(userText(first[0]), /<selection>\n片段\n<\/selection>/);
	assert.match(userText(first[0]), /<context>\n\[assistant\]\n背景\n<\/context>/);

	const history = [
		{ question: "第一问", answer: fakeAnswer("答一") },
		{ question: "第二问", answer: fakeAnswer("答二") },
	];
	const third = assembleMessages(selection, bg, history, "第三问");
	assert.deepEqual(
		third.map((m) => m.role),
		["user", "assistant", "user", "assistant", "user"],
	);
	// U1 与第一轮完全相同 → prefix 缓存可命中
	assert.deepEqual(third[0].content, first[0].content);
	assert.equal(third[0].role, "user");
	assert.equal(textOf(history[0].answer), "答一");
});

test("wrapFirstQuestion: 没有背景时省略 <context>", () => {
	const text = wrapFirstQuestion("s", undefined, "q");
	assert.ok(!text.includes("<context>"));
	assert.match(text, /<question>\nq\n<\/question>$/);
});

// ---------- readSelection ----------

test("readSelection: 有方法且有选区 → 返回文本", () => {
	assert.equal(readSelection({ getActiveSelectionText: () => "hello" }), "hello");
});

test("readSelection: 方法不存在 / 抛错 / 空白 → undefined", () => {
	assert.equal(readSelection({}), undefined);
	assert.equal(readSelection(undefined), undefined);
	assert.equal(readSelection(null), undefined);
	assert.equal(readSelection({ getActiveSelectionText: () => { throw new Error("升级后改名"); } }), undefined);
	assert.equal(readSelection({ getActiveSelectionText: () => "   " }), undefined);
	assert.equal(readSelection({ getActiveSelectionText: () => undefined }), undefined);
	assert.equal(readSelection({ getActiveSelectionText: "not a function" }), undefined);
});

test("readPastedSelection: accepts explicit multiline paste, not ordinary keystrokes", () => {
	assert.equal(readPastedSelection("\x1b[200~ first\r\nsecond \x1b[201~"), "first\nsecond");
	assert.equal(readPastedSelection("typed text"), undefined);
	assert.equal(readPastedSelection("\x1b[200~unfinished"), undefined);
	assert.equal(readPastedSelection("\x1b[200~  \x1b[201~"), undefined);
});

test("source previews strip terminal controls", () => {
	assert.equal(readPastedSelection("\x1b[200~\x1b]52;c;data\x07\x1b[31mhello\x1b[0m\x00\x1b[201~"), "hello");
	assert.equal(readSelection({ getActiveSelectionText: () => "\x1b[31mhello\x1b[0m" }), "hello");
});

// ---------- overlay_geometry ----------

test("overlayWidth: 70% 列数，夹在 [40, 100]", () => {
	assert.equal(overlayWidth(80), 56);
	assert.equal(overlayWidth(200), 100);
	assert.equal(overlayWidth(30), 40);
});

test("overlayMaxHeight: 终端行数×60%，小屏不贴边", () => {
	assert.equal(overlayMaxHeight(30), 18);
	assert.equal(overlayMaxHeight(50), 30);
	assert.equal(overlayMaxHeight(24), 14);
	assert.equal(overlayMaxHeight(12), 8, "小屏时让出上下边距，不再强行 10 行");
});

test("fitHeight: 刚好包住内容，到上限停住", () => {
	assert.equal(fitHeight(6, 18), 6, "内容少时框小");
	assert.equal(fitHeight(12, 18), 12, "随内容长高");
	assert.equal(fitHeight(40, 18), 18, "到上限不再长，交出滚动条");
	assert.equal(fitHeight(0, 18), 1);
	assert.equal(fitHeight(7.9, 18), 7);
});

test("settleScroll: 跟随中贴底；用户上翻后保持位置", () => {
	assert.deepEqual(settleScroll(0, 100, 10, true), { contentHeight: 100, viewportHeight: 10, scrollTop: 90, followingEnd: true });
	assert.deepEqual(settleScroll(40, 100, 10, false), { contentHeight: 100, viewportHeight: 10, scrollTop: 40, followingEnd: false });
	// 内容缩短后位置被夹回合法范围，到底就恢复跟随
	assert.equal(settleScroll(90, 30, 10, false).scrollTop, 20);
	assert.equal(settleScroll(90, 30, 10, false).followingEnd, true);
	// 内容没超出视口：位置 0，跟随
	assert.deepEqual(settleScroll(5, 3, 10, false), { contentHeight: 3, viewportHeight: 10, scrollTop: 0, followingEnd: true });
});

test("scrollBy / scrollTo: 夹到范围，到底恢复跟随", () => {
	const g = { contentHeight: 50, viewportHeight: 10, scrollTop: 40 };
	assert.equal(scrollBy(g, -5).scrollTop, 35);
	assert.equal(scrollBy(g, -5).followingEnd, false);
	assert.equal(scrollBy(g, 100).scrollTop, 40);
	assert.equal(scrollBy(g, 100).followingEnd, true);
	assert.equal(scrollBy(g, -100).scrollTop, 0);
	assert.equal(scrollTo(g, 17).scrollTop, 17);
});

 test("scrollbarThumb: 没溢出不画；溢出时滑块位置随滚动移动", () => {
	assert.equal(scrollbarThumb(10, 10, 0), undefined);
	assert.equal(scrollbarThumb(5, 10, 0), undefined);
	const top = scrollbarThumb(100, 10, 0);
	assert.equal(top?.start, 0);
	assert.equal(top?.length, 1);
	const bottom = scrollbarThumb(100, 10, 90);
	assert.equal(bottom?.start, 9);
	// 刚溢出一行：滑块几乎占满轨道（round(10/11×10) = 9）
	const slight = scrollbarThumb(11, 10, 0);
	assert.equal(slight?.length, 9);
});

// ---------- model spec / saveConfig ----------

test("parseModelSpec: 只按第一个斜杠切，model-id 可含 /", () => {
	assert.deepEqual(parseModelSpec("zai-coding-cn/glm-5.4"), { provider: "zai-coding-cn", id: "glm-5.4" });
	assert.deepEqual(parseModelSpec("openrouter/meta/llama-3"), { provider: "openrouter", id: "meta/llama-3" });
	assert.equal(parseModelSpec("glmp-5.4"), undefined);
	assert.equal(parseModelSpec("/glm-5.4"), undefined);
	assert.equal(parseModelSpec("zai-coding-cn/"), undefined);
	assert.equal(formatModelRef({ provider: "a", id: "b/c" }), "a/b/c");
});

test("saveConfig: 合并写回，保留其他字段；文件不存在则新建", () => {
	const dir = mkdtempSync(join(tmpdir(), "ask-selection-save-"));
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify({ model: "a/b", contextMessages: 5, thinkingLevel: "low" }));
	assert.deepEqual(saveConfig({ model: "c/d" }, path), { ok: true });
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { model: "c/d", contextMessages: 5, thinkingLevel: "low" });

	const fresh = join(dir, "fresh.json");
	assert.deepEqual(saveConfig({ model: "x/y" }, fresh), { ok: true });
	assert.deepEqual(JSON.parse(readFileSync(fresh, "utf8")), { model: "x/y" });

	assert.equal(saveConfig({ model: "x/y" }, "/nonexistent-dir/config.json").ok, false);
});

// ---------- config ----------

test("saveConfig: reports malformed JSON without replacing it", () => {
	const path = join(mkdtempSync(join(tmpdir(), "ask-selection-invalid-")), "config.json");
	writeFileSync(path, "{broken");
	assert.equal(saveConfig({ model: "foo/bar" }, path).ok, false);
	assert.equal(readFileSync(path, "utf8"), "{broken");
});

test("mergeConfig: 非法字段回退默认值，合法字段覆盖", () => {
	const merged = mergeConfig({
		model: " openai/gpt-5 ",
		contextMessages: -1,
		shortcut: "",
		thinkingLevel: "ultra",
	});
	assert.equal(merged.model, "openai/gpt-5");
	assert.equal(merged.contextMessages, DEFAULT_CONFIG.contextMessages);
	assert.equal(merged.shortcut, DEFAULT_CONFIG.shortcut);
	assert.equal(merged.thinkingLevel, undefined);
	assert.equal(mergeConfig({ thinkingLevel: "low" }).thinkingLevel, "low");
	assert.equal(mergeConfig(null).model, DEFAULT_CONFIG.model);
});

test("loadConfig: 文件不存在用默认值；存在则合并", () => {
	assert.deepEqual(loadConfig("/nonexistent/ask-selection.json"), { ...DEFAULT_CONFIG });
	const dir = mkdtempSync(join(tmpdir(), "ask-selection-"));
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify({ contextMessages: 7 }));
	assert.equal(loadConfig(path).contextMessages, 7);
	assert.equal(loadConfig(path).model, DEFAULT_CONFIG.model);
});

test("paintBackground paints every visible run and pads with painted spaces, keeping sequences", async () => {
	const { paintBackground, plainText } = await import("../src/surface_paint.ts");
	// A painter with the same shape as the real theme.bg(): SGR background, text, background reset.
	const bg = (_token: ThemeBg, text: string) => `\x1b[48;2;1;2;3m${text}\x1b[49m`;
	const line = "\x1b[31mred\x1b[39m plain \x1b]8;;https://x\x07link\x1b]8;;\x07";
	const BG = "\x1b[48;2;1;2;3m", OFF = "\x1b[49m";
	const wrap = (t: string) => `${BG}${t}${OFF}`;
	// The line is 14 columns wide; ask for 18 so four painted pad cells are appended. Every visible run
	// ("red", " plain ", "link") is wrapped; the SGR and OSC sequences pass through untouched.
	const out = paintBackground(line, "customMessageBg", 18, bg);
	assert.equal(out, `\x1b[31m${wrap("red")}\x1b[39m${wrap(" plain ")}\x1b]8;;https://x\x07${wrap("link")}\x1b]8;;\x07${wrap("    ")}`);
	assert.equal(plainText(out), "red plain link    ");
	// Exactly the line width: no pad at all. Wider than asked: the compositor truncates, not us.
	assert.equal(paintBackground(line, "customMessageBg", 14, bg), `\x1b[31m${wrap("red")}\x1b[39m${wrap(" plain ")}\x1b]8;;https://x\x07${wrap("link")}\x1b]8;;\x07`);
	assert.equal(paintBackground("abc", "customMessageBg", 2, bg), wrap("abc"));
	assert.equal(paintBackground("", "customMessageBg", 3, bg), wrap("   "));
});

test("paintBackground treats a wide (CJK) character as two columns when padding", async () => {
	const { paintBackground, plainText } = await import("../src/surface_paint.ts");
	const bg = (_token: ThemeBg, text: string) => `\x1b[48;2;1;2;3m${text}\x1b[49m`;
	// "中" and "文" are double-width: the line is 4 columns, so a 6-column box gets 2 pad cells.
	const out = paintBackground("中文", "customMessageBg", 6, bg);
	assert.equal(plainText(out), "中文  ");
	// pi-tui's APC cursor marker (ESC _ pi: … ESC \) carries no width and must pass through untouched.
	const withMarker = paintBackground("\x1b_pi:cursor\x1b\\x", "customMessageBg", 3, bg);
	assert.equal(plainText(withMarker), "x  ");
	assert.ok(withMarker.includes("\x1b_pi:cursor\x1b\\"), "the cursor marker survives");
});

test("thinking options follow the model: full tiers, reduced tiers, no reasoning", async () => {
	const { thinkingOptions, thinkingChoiceFromValue } = await import("../src/thinking_level.ts");
	// Compare as persisted choices; the picker's own value for the default is its visible label.
	const choices = (model: Parameters<typeof thinkingOptions>[0]) => thinkingOptions(model).map((o) => thinkingChoiceFromValue(o.value));
	// A model with reasoning and no map offers pi's standard tiers (xhigh/max only when mapped).
	assert.deepEqual(choices({ reasoning: true }), ["default", "off", "minimal", "low", "medium", "high"]);
	// Explicit mapping adds the extended tiers; a null mapping removes one.
	assert.deepEqual(choices({ reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } }), ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(choices({ reasoning: true, thinkingLevelMap: { medium: null } }), ["default", "off", "minimal", "low", "high"]);
	// A model that cannot think: only "default" and "off", nothing to cycle through.
	assert.deepEqual(choices({ reasoning: false }), ["default", "off"]);
	// The picker filters on `value`, so the default's value is its label and maps back to "default".
	const first = thinkingOptions({ reasoning: true })[0];
	assert.equal(first.value, "provider default");
	assert.equal(thinkingChoiceFromValue(first.value), "default");
	assert.equal(thinkingChoiceFromValue("nonsense"), "default", "an unknown value falls back, never throws");
});
test("reasoningFor clamps a saved tier to what the model supports", async () => {
	const { reasoningFor } = await import("../src/thinking_level.ts");
	const full = { reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } };
	const small = { reasoning: true, thinkingLevelMap: { xhigh: null, max: null } };
	assert.equal(reasoningFor(full, "high"), "high");
	assert.equal(reasoningFor(full, "xhigh"), "xhigh");
	// Saved xhigh on a model without it: clamped to the nearest supported tier instead of failing.
	assert.equal(reasoningFor(small, "xhigh"), "high");
	// default / off / unset all mean "send nothing": the provider decides.
	assert.equal(reasoningFor(full, "default"), undefined);
	assert.equal(reasoningFor(full, "off"), undefined);
	assert.equal(reasoningFor(full, undefined), undefined);
	// A model that cannot think: never send a tier.
	assert.equal(reasoningFor({ reasoning: false }, "high"), undefined);
});

test("nextThinkingChoice cycles through exactly the offered options and wraps", async () => {
	const { nextThinkingChoice } = await import("../src/thinking_level.ts");
	const small = { reasoning: true, thinkingLevelMap: { xhigh: null, max: null } };
	assert.equal(nextThinkingChoice(small, undefined), "off");
	assert.equal(nextThinkingChoice(small, "off"), "minimal");
	assert.equal(nextThinkingChoice(small, "high"), "default", "wraps back to the provider default");
	// A model that cannot think: cycling stays between default and off (there is nothing else).
	assert.equal(nextThinkingChoice({ reasoning: false }, "default"), "off");
});
