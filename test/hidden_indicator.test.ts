import assert from "node:assert/strict";
import { test } from "node:test";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { HiddenIndicator, answerPreview, hiddenIndicatorParts, hiddenIndicatorText, type HiddenIndicatorState } from "../src/hidden_indicator.ts";

/** A complete pi-tui mouse event; only type and button matter to the indicator. */
const mouse = (type: TuiMouseEvent["type"], button: TuiMouseEvent["button"]): TuiMouseEvent => ({
	type, button, x: 2, y: 0, screenX: 2, screenY: 0, width: 70, height: 1, shift: false, alt: false, ctrl: false,
});

const base: HiddenIndicatorState = { busy: false, turns: 0, fresh: false, failed: false, preview: undefined, activity: undefined, restoreKey: "Alt+H" };

test("hidden indicator: the status phrase follows the hidden chat", () => {
	const line = (patch: Partial<HiddenIndicatorState>) => hiddenIndicatorText({ ...base, ...patch }, 120);
	assert.ok(line({ busy: true }).includes("answering…"));
	assert.ok(line({ busy: true, activity: "read src/a.ts" }).includes("answering… (read src/a.ts)"), "what the model is doing right now");
	assert.ok(line({ fresh: true, turns: 2 }).includes("✔ new answer"), "an answer that landed while hidden outranks the count");
	assert.ok(line({ turns: 1 }).includes("1 answer"));
	assert.ok(line({ turns: 3 }).includes("3 answers"));
	assert.ok(line({}).includes("nothing asked yet"));
	// Every variant names the key, whatever else fits.
	for (const patch of [{}, { busy: true }, { fresh: true }, { turns: 3 }]) assert.ok(line(patch).includes("Alt+H restores"), JSON.stringify(patch));
});

test("hidden indicator: a narrow terminal drops the extras, never the key", () => {
	const state = { ...base, fresh: true };
	const wide = hiddenIndicatorParts(state, 120).join(" · ");
	assert.equal(wide, "🙈 ask hidden · ✔ new answer · Alt+H restores · click to restore");
	const withoutClick = "🙈 ask hidden · ✔ new answer · Alt+H restores";
	// Exactly the width of the line without the click hint: it must fit, so the hint is what goes.
	assert.deepEqual(hiddenIndicatorParts(state, visibleWidth(withoutClick)), withoutClick.split(" · "));
	// One column less: the status goes too, the key stays.
	const bare = "🙈 ask hidden · Alt+H restores";
	assert.deepEqual(hiddenIndicatorParts(state, visibleWidth(withoutClick) - 1), bare.split(" · "));
	assert.deepEqual(hiddenIndicatorParts(state, visibleWidth(bare)), bare.split(" · "));
	// Absurdly narrow: cut with pi's ellipsis rather than wrapping or overflowing.
	const tiny = hiddenIndicatorText(state, 10);
	assert.equal(visibleWidth(tiny), 10);
	assert.equal(tiny.replace(/\x1b\[[0-9;]*m/g, ""), "🙈 ask ...");
});

test("hidden indicator: the component pads to the width, colours the title, and takes clicks", () => {
	const state: HiddenIndicatorState = { ...base, turns: 2 };
	let restored = 0;
	// Real escape sequences, like a pi theme produces: truncation and padding must see through them.
	const ansi = (part: "accent" | "muted", text: string) => `\x1b[${part === "accent" ? "35" : "90"}m${text}\x1b[0m`;
	const component = new HiddenIndicator(() => state, ansi, () => { restored++; });
	const [line] = component.render(70);
	assert.equal(visibleWidth(line), 70, "padded to the full width so the whole row is the hit area");
	assert.equal(line.replace(/\x1b\[[0-9;]*m/g, ""), "🙈 ask hidden · 2 answers · Alt+H restores · click to restore".padEnd(70));
	assert.ok(line.startsWith("\x1b[35m🙈 ask hidden\x1b[0m"), "the title is the accent colour");
	assert.ok(line.includes("\x1b[90mAlt+H restores\x1b[0m"), "the rest is muted");
	// The state is read on every render: no stale line.
	state.turns = 5;
	assert.ok(component.render(70)[0].includes("5 answers"));
	// Only a left click restores; a drag over the line is nothing.
	assert.equal(component.handleMouse(mouse("drag", "left")), undefined);
	assert.equal(component.handleMouse(mouse("click", "right")), undefined);
	assert.equal(restored, 0);
	assert.deepEqual(component.handleMouse(mouse("click", "left")), { handled: true });
	assert.equal(restored, 1);
});

test("hidden indicator: a new answer shows its first line, cut to the room, then dropped — the key never", () => {
	const state: HiddenIndicatorState = { ...base, fresh: true, preview: "The bug is in utils.ts:42; the retry never clears the flag." };
	const full = hiddenIndicatorParts(state, 140).join(" · ");
	assert.equal(full, "🙈 ask hidden · ✔ new answer: The bug is in utils.ts:42; the retry never clears the flag. · Alt+H restores · click to restore");
	// Exactly the width of the line without the click hint.
	const withoutClick = hiddenIndicatorParts(state, visibleWidth(full.replace(" · click to restore", "")));
	assert.equal(withoutClick.length, 3);
	assert.ok(withoutClick[1].startsWith("✔ new answer: The bug is in utils.ts:42;"), withoutClick[1]);
	// Narrower: the preview is cut to what is left, never the status or the key.
	const target = visibleWidth("🙈 ask hidden · ✔ new answer: The bug is in utils.ts:42;… · Alt+H restores");
	const narrow = hiddenIndicatorParts(state, target);
	assert.equal(narrow.length, 3);
	assert.ok(narrow[1].startsWith("✔ new answer: The bug is in utils.ts:4"), narrow[1]);
	assert.ok(narrow[1].endsWith("..."), narrow[1]);
	assert.equal(visibleWidth(narrow.join(" · ")), target, "the cut preview fills the row exactly");
	assert.ok(!narrow[1].includes("\x1b"), "plain text for the parts; the component colours them");
	// Too narrow for even a few words of preview: the status alone, with the click hint back if it fits.
	const tight = hiddenIndicatorParts(state, visibleWidth("🙈 ask hidden · ✔ new answer · Alt+H restores"));
	assert.deepEqual(tight, ["🙈 ask hidden", "✔ new answer", "Alt+H restores"]);
	// A failed request is not announced as an answer.
	const failed = hiddenIndicatorParts({ ...state, failed: true }, 140).join(" · ");
	assert.ok(failed.includes("⚠ request failed"), failed);
	assert.ok(!failed.includes("The bug"), failed);
	// Only while fresh: a hidden chat with old answers shows the count, no preview.
	const old = hiddenIndicatorParts({ ...state, fresh: false, turns: 1 }, 140).join(" · ");
	assert.ok(old.includes("1 answer") && !old.includes("The bug"), old);
});

test("answerPreview: the first line without Markdown markers, whitespace collapsed, cut to 80 characters", () => {
	assert.equal(answerPreview("## Fix\n\nThe **bug** is in `utils.ts:42`.\nMore."), "Fix");
	assert.equal(answerPreview("\n\n```ts\nconst a = 1;\n```\nSee [the docs](https://x.y)."), "const a = 1;", "a fence is not a line of the answer");
	assert.equal(answerPreview("Done.\n"), "Done.");
	assert.equal(answerPreview("   "), undefined);
	assert.equal(answerPreview(""), undefined);
	assert.equal(answerPreview("```"), undefined);
	const long = answerPreview("x".repeat(100));
	assert.equal(long?.length, 80);
	assert.ok(long?.endsWith("…"));
});
