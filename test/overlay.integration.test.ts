import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { MAX_TOOL_CALLS } from "../src/side_tools.ts";
import { TuiAltScreen, type Component, type OverlayHandle, type Terminal } from "@earendil-works/pi-tui";
import register from "../src/index.ts";
import { overlayWidth } from "../src/overlay_geometry.ts";

type OverlayFactory = Parameters<ExtensionContext["ui"]["custom"]>[0];
type Request = Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[1];

// Model records as pi keeps them: `reasoning` and `thinkingLevelMap` drive which thinking levels exist.
// `main` supports every tier (xhigh/max mapped); `fast` has no xhigh/max; `out-of-scope` cannot think at all.
const mainModel: DemoModel = { provider: "demo", id: "main", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } };
const fastModel: DemoModel = { provider: "demo", id: "fast", reasoning: true, thinkingLevelMap: { xhigh: null, max: null } };
const secretModel: DemoModel = { provider: "demo", id: "out-of-scope", reasoning: false };
const selectedText = "This phrase belongs to a chat message";
const reply = Array.from({ length: 32 }, (_, i) => `Answer line ${i + 1}`).join("\n\n");
const noop = () => {};

/**
 * pi's real KeybindingsManager, so `app.thinking.cycle` resolves to whatever the user's keybindings
 * say (shift+tab by default). It is only re-exported as a *type* from the package root and deep imports
 * are blocked by the `exports` map, so this loads it by file path — the same way the visual snapshot
 * reaches the live Theme. Tests only; the product code never does this. No fallback: if pi's module
 * cannot be loaded the tests must fail loudly rather than silently test a hard-coded key.
 */
const keybindingsModule = (async () => {
	const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	return import(pathToFileURL(join(piEntry, "..", "core", "keybindings.js")).href);
})();

/** Drives the real Pi fullscreen renderer with a scripted model. */
type DemoModel = { provider: string; id: string; reasoning: boolean; thinkingLevelMap?: Record<string, string | null> };

function setup(options: { scopedModels?: readonly { model: DemoModel }[]; realTheme?: Theme; base?: Component; config?: object; branch?: unknown[] } = {}) {
	const { KeybindingsManager } = keybindingsSync;
	const directory = mkdtempSync(join(tmpdir(), "ask-selection-integration-"));
	process.env.PI_CODING_AGENT_DIR = directory;
	// The entry reads its config when it registers, so a test that needs settings writes them first.
	if (options.config) writeFileSync(join(directory, "ask-selection.json"), JSON.stringify(options.config));
	let input = (_: string) => {};
	const terminal = {
		rows: 30, columns: 80, kittyProtocolActive: false,
		start: (callback: (data: string) => void) => { input = callback; },
		write: noop, stop: noop, showCursor: noop, hideCursor: noop,
	};
	const tui = new TuiAltScreen(terminal as unknown as Terminal);
	let source: string | undefined;
	Object.defineProperty(tui, "getActiveSelectionText", { value: () => source });
	let handle: OverlayHandle;
	let open: () => Promise<void>;
	const requests: Array<{ id: string; request: Request; signal: AbortSignal | undefined; streamOptions?: { reasoning?: string } }> = [];
	const notices: string[] = [];
	const pasted: string[] = [];
	/** Each call pops the next scripted behaviour; the default completes immediately with `reply`. */
	/** Behaviours receive the request too, so a scripted tool call can look at what was sent. */
	const behaviours: Array<(signal: AbortSignal | undefined, request: Request) => AsyncGenerator> = [];
	let openCount = 0;
	const shortcuts = new Map<string, (ctx: unknown) => unknown>();
	/** The fake extension UI keeps the current widget per key; a factory is invoked once, like pi does. */
	const widgets = new Map<string, { lines?: string[]; component?: { render(width: number): string[] }; placement?: string }>();
	const fakeTheme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text };
	const context = {
		mode: "tui",
		cwd: directory,
		model: mainModel,
		scopedModels: options.scopedModels ?? [],
		// The default branch: one assistant message that contains the selection. Tests with a richer transcript pass `branch`.
		sessionManager: {
			getBranch: () => options.branch ?? [{ type: "message", message: { role: "assistant", content: `${selectedText} — main-chat background` } }],
		},
		modelRegistry: {
			find: (_: string, id: string) => [mainModel, fastModel, secretModel].find((model) => model.id === id),
			getAvailable: () => [mainModel, fastModel, secretModel],
			async *streamSimple(model: typeof mainModel, request: Request, streamOptions?: { signal?: AbortSignal; reasoning?: string }) {
				requests.push({ id: model.id, request, signal: streamOptions?.signal, streamOptions });
				const behaviour = behaviours.shift();
				if (behaviour) {
					yield* behaviour(streamOptions?.signal, request);
					return;
				}
				yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" } };
			},
		},
		ui: {
			notify: (message: string) => { notices.push(message); },
			pasteToEditor: (text: string) => { pasted.push(text); },
			setWidget: (key: string, content: string[] | ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined, options?: { placement?: string }) => {
				if (content === undefined) { widgets.delete(key); return; }
				widgets.set(key, Array.isArray(content) ? { lines: content, placement: options?.placement } : { component: content(tui, fakeTheme) as { render(width: number): string[] }, placement: options?.placement });
			},
			custom: (factory: OverlayFactory, settings: { overlayOptions?: object; onHandle?: (handle: OverlayHandle) => void }) => new Promise((resolve) => {
				openCount++;
				const keybindings = new KeybindingsManager({}, join(directory, "keybindings.json"));
				const component = factory(tui, options.realTheme ?? fakeTheme as never, keybindings as never, (value) => {
					handle.hide();
					resolve(value);
				});
				assert.ok(!(component instanceof Promise));
				handle = tui.showOverlay(component as never, settings.overlayOptions as never);
				// pi hands the handle to the caller this way; the extension hides and restores through it.
				settings.onHandle?.(handle);
				// Render synchronously so the first frame exists before any assertion reads it.
				tui.renderNow();
			}),
		},
	};
	const events = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	register({
		registerShortcut: (key: string, settings: { handler: (ctx: unknown) => unknown }) => { shortcuts.set(key, settings.handler); },
		registerCommand: (_name, command) => {
			open = async () => { await command.handler("", context as never); };
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => { events.set(event, handler); return noop; },
	} as Pick<ExtensionAPI, "registerShortcut" | "registerCommand" | "on"> as ExtensionAPI);
	if (options.realTheme === undefined) initTheme("dark");
	if (options.base) tui.addChild(options.base);
	tui.start();
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	/** Tool calls and image loading go through the real file system and lazy imports; wait for them. */
	const waitFor = (predicate: () => boolean, timeoutMs = 10_000) => new Promise<void>((resolve, reject) => {
		const started = Date.now();
		const tick = () => {
			if (predicate()) { resolve(); return; }
			if (Date.now() - started > timeoutMs) { reject(new Error("waitFor timed out")); return; }
			setTimeout(tick, 10);
		};
		tick();
	});
	const key = (data: string) => input(data);
	const mouse = (button: number, x: number, y: number, suffix = "M") => input(`\x1b[<${button};${x + 1};${y + 1}${suffix}`);
	const bounds = () => { tui.renderNow(); assert.ok(tui.hasOverlay(), "overlay is open"); return handle.getBounds()!; };
	const screen = () => {
		tui.renderNow();
		// Pi ends every cell run with a style/hyperlink reset; strip them so `includes()` sees the text.
		return tui.getScreenLines().map((line) => line.replace(/\x1b\[[0-9;]*m|\x1b\]8;;\x07/g, ""));
	};
	const text = (value: unknown) => JSON.stringify(value);
	const select = (value: string | undefined) => { source = value; };
	const resize = (rows: number) => { terminal.rows = rows; };
	const rawScreen = () => { tui.renderNow(); return tui.getScreenLines(); };
	return { tui, requests, notices, behaviours, pasted, open: () => open!(), flush, waitFor, key, mouse, bounds, screen, rawScreen, text, select, resize,
		directory,
		write: (name: string, body: string | Buffer) => { writeFileSync(join(directory, name), body); },
		isHidden: () => handle.isHidden(),
		openCount: () => openCount,
		/** What the main editor does when an extension shortcut fires: call the registered handler. */
		shortcut: (key: string) => shortcuts.get(key)?.(context),
		/** What pi does when a lifecycle event fires: call the handler with the context. */
		emit: (event: string) => events.get(event)?.({}, context),
		shortcutKeys: () => [...shortcuts.keys()],
		widget: (key: string): string[] | undefined => { const w = widgets.get(key); if (!w) return undefined; return w.component ? w.component.render(tui.terminal.columns) : w.lines; },
		widgetPlacement: (key: string) => widgets.get(key)?.placement,
		widgetComponent: (key: string) => widgets.get(key)?.component as { handleMouse(event: unknown): unknown } | undefined,
		settings: () => JSON.parse(readFileSync(join(directory, "ask-selection.json"), "utf8")),
		close: () => {
			tui.stop();
			delete process.env.PI_CODING_AGENT_DIR;
			rmSync(directory, { recursive: true, force: true });
		} };
}

const harnesses: ReturnType<typeof setup>[] = [];
/** pi's manager, loaded once before the first test runs (see `before`). */
let keybindingsSync: { KeybindingsManager: new (userBindings?: object, configPath?: string) => { getKeys(action: string): string[] } };

function create(options?: Parameters<typeof setup>[0]) {
	if (!keybindingsSync) throw new Error("keybindings module not loaded: the `before` hook did not run");
	const harness = setup(options);
	harnesses.push(harness);
	return harness;
}
before(async () => { keybindingsSync = await keybindingsModule; });
afterEach(() => { for (const harness of harnesses.splice(0)) harness.close(); });

/** A model that streams one visible chunk, then waits for the signal like a real provider would. */
async function* streamThenHang(signal?: AbortSignal) {
	yield { type: "text_delta", contentIndex: 0, delta: "Partial answer", partial: { role: "assistant", content: [{ type: "text", text: "Partial answer" }] } };
	await new Promise<void>((resolve) => {
		if (!signal) return;
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});
	yield { type: "error", reason: "aborted", error: { role: "assistant", content: [{ type: "text", text: "Partial answer" }], stopReason: "aborted" } };
}

test("Pi fullscreen overlay: source isolation, quick explanation, growth, drag and user settings", async () => {
	const h = create();
	try {
		h.select(selectedText);
		const first = h.open();
		const initial = h.bounds();
		// The declared rectangle is exactly the box: the overlay is not over-declared. (title, passage,
		// subject line, scope, tools, input, bottom)
		assert.ok(initial.height <= 7, `empty box is ${initial.height} rows`);
		assert.equal(initial.width, overlayWidth(h.tui.terminal.columns), "rectangle width = box width");
		assert.ok(h.screen().some((line) => line.includes("Enter to explain")));
		h.mouse(0, initial.col + 7, initial.row);
		h.mouse(32, 13, 4);
		assert.deepEqual([h.bounds().col, h.bounds().row], [6, 4]);
		h.mouse(0, 13, 4, "m");
		assert.equal(h.requests.length, 0);
		h.key("\r");
		await h.flush();
		assert.equal(h.requests.length, 0, "the first Enter only fills in the suggested question");
		h.bounds();
		assert.ok(h.screen().some((line) => line.includes("Enter to send")), "the box says how to send or edit it");
		assert.ok(h.screen().some((line) => line.includes("Explain this passage")), "the suggested question is visible in the box");
		h.key("\r");
		await h.flush();
		assert.equal(h.requests[0]?.id, mainModel.id);
		assert.match(h.text(h.requests[0].request), /main-chat background/);
		assert.match(h.text(h.requests[0].request), /Explain this passage in plain language/);
		// Grows with the answer, capped at 60% of 30 rows = 18 rows.
		assert.equal(h.bounds().height, 18);
		assert.ok(h.screen().some((line) => line.includes("┃")));
		h.key("\r");
		await h.flush();
		assert.equal(h.requests.length, 1, "blank follow-up does not call the model");
		h.key("\x1bm");
		h.bounds();
		h.key("\x1b[B");
		h.key("\r");
		await h.flush();
		assert.ok(h.notices.some((n) => n.includes("demo/fast")), "the switch is confirmed to the user");
		assert.equal(h.settings().model, "demo/fast");
		h.key("\x1b");
		await first;

		h.select(undefined);
		const pasted = h.open();
		h.bounds();
		h.key("\r");
		h.key("\x1b[200~explicitly pasted source\nline two\x1b[201~");
		await h.flush();
		assert.equal(h.requests.length, 1, "no selection or explicit paste alone does not submit");
		h.key("\r");
		await h.flush();
		assert.equal(h.requests.length, 1, "first Enter only fills in the suggestion");
		h.key("\r");
		await h.flush();
		assert.equal(h.requests[1]?.id, fastModel.id);
		assert.match(h.text(h.requests[1].request), /explicitly pasted source/);
		assert.doesNotMatch(h.text(h.requests[1].request), /main-chat background/);
		assert.doesNotMatch(h.text(JSON.parse(h.text(h.requests[1].request)).messages), /<context>/);
		h.key("\x1b");
		await pasted;
	} finally { /* afterEach closes */ }
});

test("switching the model inside one overlay applies to the very next question", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("first"); h.key("\r");
	await h.flush();
	h.key("\x1bm");
	h.key("demo/fast");
	h.bounds();
	// The header still shows the *current* model, so only inspect the list body below it.
	const listBody = h.screen().slice(h.bounds().row + 1);
	assert.ok(listBody.some((line) => line.includes("demo/fast")), "filter keeps the chosen model in the list");
	assert.ok(!listBody.some((line) => line.includes("demo/main")), "other models are filtered out of the list");
	h.key("\r");
	assert.equal(h.requests.length, 1, "choosing a model does not itself call the model");
	assert.equal(h.screen().some((line) => line.includes("demo/fast")), true, "header shows the new model");
	h.key("second"); h.key("\r");
	await h.flush();
	assert.deepEqual(h.requests.map((r) => r.id), [mainModel.id, fastModel.id]);
	h.key("\x1b");
	await opened;
	assert.equal(h.settings().model, "demo/fast");
});

test("the model picker honours the session's scoped model list", async () => {
	const h = create({ scopedModels: [{ model: fastModel }] });
	h.select(selectedText);
	const opened = h.open();
	h.key("\x1bm");
	h.key("\x1b[B");
	h.bounds();
	assert.ok(!h.screen().some((line) => line.includes("out-of-scope")), "models outside the session scope are not offered");
	assert.ok(h.screen().some((line) => line.includes("demo/fast")));
	h.key("\r");
	h.key("q"); h.key("\r");
	await h.flush();
	assert.equal(h.requests[0]?.id, fastModel.id);
	h.key("\x1b");
	await opened;
});

test("Esc cancels a streaming answer, keeps the partial text and the next question still works", async () => {
	const h = create();
	h.behaviours.push(streamThenHang);
	h.select(selectedText);
	const opened = h.open();
	h.key("q"); h.key("\r");
	await h.flush();
	assert.equal(h.requests.length, 1);
	h.key("\x1b");
	await h.flush();
	await h.flush();
	assert.equal(h.requests[0].signal?.aborted, true, "Esc aborts the request signal");
	assert.ok(h.screen().some((line) => line.includes("Partial answer")), "partial answer is kept");
	assert.ok(h.screen().some((line) => line.includes("(cancelled)")));
	h.key("again"); h.key("\r");
	await h.flush();
	assert.equal(h.requests.length, 2, "overlay is idle again and accepts the next question");
	h.key("\x1b");
	await opened;
});

test("Esc twice closes the overlay even when the provider ignores the abort signal", async () => {
	const h = create();
	/** Never settles: a provider that ignores `signal`. */
	h.behaviours.push(() => (async function* () { await new Promise<void>(() => {}); yield; })());
	h.select(selectedText);
	const opened = h.open();
	h.key("q"); h.key("\r");
	await h.flush();
	h.key("\x1b");
	await h.flush();
	assert.equal(h.tui.hasOverlay(), true, "first Esc only requests cancellation");
	h.key("\x1b");
	await opened;
	assert.equal(h.tui.hasOverlay(), false, "second Esc closes the overlay");
	assert.equal(h.requests[0].signal?.aborted, true);
});

test("a terminal too small to preview the source refuses to submit it", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.resize(8);
	h.bounds();
	h.key("\r");
	await h.flush();
	assert.equal(h.requests.length, 0, "nothing is sent when the source cannot be shown");
	h.key("\x1b");
	await opened;
});

test("a pasted source gets a system prompt that does not claim a conversation context", async () => {
	const h = create();
	h.select(undefined);
	const opened = h.open();
	h.key("\x1b[200~pasted only\x1b[201~");
	h.key("\r");
	h.key("\r");
	await h.flush();
	const systemPrompt = String(h.requests[0].request.systemPrompt);
	assert.match(systemPrompt, /pasted a passage/);
	assert.doesNotMatch(systemPrompt, /<context>|selected a passage from a conversation/);
	h.key("\x1b");
	await opened;
});

test("the suggested question can be edited or cleared before it is sent", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("\r");
	await h.flush();
	h.key("\x7f");
	h.bounds();
	assert.ok(!h.screen().some((line) => line.includes("Explain this passage")), "Backspace clears the suggestion");
	assert.equal(h.requests.length, 0);
	h.key("\r");
	await h.flush();
	h.key("\r");
	await h.flush();
	assert.equal(h.requests.length, 1, "a fresh Enter re-fills and the next Enter sends");
	h.key("\x1b");
	await opened;

	const g = create();
	g.select(selectedText);
	const second = g.open();
	g.key("\r");
	g.key("why");
	g.key("\r");
	await g.flush();
	assert.match(g.text(g.requests[0].request), /why/);
	assert.doesNotMatch(g.text(g.requests[0].request), /Explain this passage/, "typing replaces the suggestion instead of appending to it");
	g.key("\x1b");
	await second;
});

test("the waiting indicator shows elapsed time and the cancel hint", async () => {
	const h = create();
	h.behaviours.push(streamThenHang);
	h.select(selectedText);
	const opened = h.open();
	h.key("q"); h.key("\r");
	await h.flush();
	assert.ok(h.screen().some((line) => line.includes("Esc cancels")), "the user is told how to cancel");
	await new Promise((resolve) => setTimeout(resolve, 1100));
	h.bounds();
	assert.ok(h.screen().some((line) => /thinking 1s/.test(line)), "elapsed seconds appear while waiting");
	h.key("\x1b");
	await h.flush(); await h.flush();
	assert.ok(!h.screen().some((line) => /thinking \d+s · Esc cancels/.test(line)), "the indicator goes away once the answer settles");
	h.key("\x1b");
	await opened;
});

test("Ctrl+E asks how much to carry back; the default is the last answer only", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("first"); h.key("\r");
	await h.flush();
	h.key("second"); h.key("\r");
	await h.flush();
	h.key("\x05");
	h.bounds();
	const body = h.screen().slice(h.bounds().row + 1);
	assert.ok(body.some((line) => line.includes("last answer only")), "the insert menu is shown");
	assert.ok(body.some((line) => line.includes("the whole exchange + the source passage")));
	h.key("\r");
	await opened;
	const draft = h.pasted[0];
	assert.ok(draft.includes("Q: second"), "the last answer is carried back");
	assert.ok(!draft.includes("Q: first"), "earlier turns are not included by default");
	assert.ok(!draft.includes("This phrase belongs"), "the source passage is not included by default");
});

test("Ctrl+E can carry the whole exchange, with or without the source passage", async () => {
	const h = create();
	h.select(selectedText);
	let opened = h.open();
	h.key("first"); h.key("\r");
	await h.flush();
	h.key("second"); h.key("\r");
	await h.flush();
	h.key("\x05");
	h.key("\x1b[B");
	h.key("\r");
	await opened;
	let draft = h.pasted[0];
	assert.ok(draft.includes("Q: first") && draft.includes("Q: second"), "both turns are included");
	assert.ok(!draft.includes("This phrase belongs to a chat message"), "the source is still excluded for 'all'");

	h.select(selectedText);
	opened = h.open();
	h.key("only"); h.key("\r");
	await h.flush();
	h.key("\x05");
	h.key("\x1b[B"); h.key("\x1b[B");
	h.key("\r");
	await opened;
	draft = h.pasted[1];
	assert.ok(draft.startsWith("About this passage:\nThis phrase belongs to a chat message"), "the source passage is included verbatim");
	assert.ok(draft.includes("Q: only"));
});

test("Ctrl+E with no answers yet does nothing, and Esc in the insert menu keeps the overlay", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("\x05");
	h.bounds();
	assert.equal(h.tui.hasOverlay(), true);
	assert.ok(!h.screen().some((line) => line.includes("last answer only")), "no menu before there is an answer");
	h.key("q"); h.key("\r");
	await h.flush();
	h.key("\x05");
	h.key("\x1b");
	h.bounds();
	assert.equal(h.tui.hasOverlay(), true, "Esc cancels the menu without closing the overlay");
	assert.ok(h.screen().some((line) => line.includes("Answer line 2")), "the conversation is still shown");
	h.key("\x1b");
	await opened;
});

/**
 * Visual snapshot, off by default (`ASK_SELECTION_SNAPSHOT=1 node --test …`). Drives the real pipeline —
 * extension → ctx.ui.custom → TuiAltScreen → compositor — with the real Pi theme, over a fake transcript,
 * and writes an HTML rendering of the screen to /tmp/ask-selection-snapshot.html for a human to look at.
 */
test("snapshot: the overlay with its border and opaque surface, dark and light", { skip: !process.env.ASK_SELECTION_SNAPSHOT }, async () => {
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	const cells = (line: string) => {
		let fg = "var(--fg)", bg = "var(--bg)", out = "";
		const re = /\x1b\[([0-9;]+)m|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)|([\s\S])/g; let m: RegExpExecArray | null;
		while ((m = re.exec(line))) {
			if (m[1] !== undefined) {
				const p = m[1].split(";").map(Number);
				if (p[0] === 0) { fg = "var(--fg)"; bg = "var(--bg)"; }
				else if (p[0] === 39) fg = "var(--fg)"; else if (p[0] === 49) bg = "var(--bg)";
				else if (p[0] === 38 && p[1] === 2) fg = `rgb(${p[2]},${p[3]},${p[4]})`;
				else if (p[0] === 48 && p[1] === 2) bg = `rgb(${p[2]},${p[3]},${p[4]})`;
				continue;
			}
			if (m[2] === undefined) continue; // OSC-8 hyperlink wrapper: no visible cell
			out += `<span style="color:${fg};background:${bg}">${esc(m[2])}</span>`;
		}
		return out;
	};
	const transcript = [
		"", "  You   22:41", "  can you explain what this clamp helper does and whether it",
		"  handles NaN correctly?", "", "  pi    22:41",
		"  It bounds a value between lo and hi. For NaN, both Math.max and",
		"  Math.min return NaN, so NaN passes straight through — worth",
		"  guarding at the call site if the input can be NaN.", "", "  " + "─".repeat(56), "  › ",
	];
	const base: Component = { render: (width: number) => transcript.map((l) => l.padEnd(width)), invalidate() {} };
	const panels: string[] = [];
	for (const name of ["dark", "light"] as const) {
		initTheme(name);
		// Resolve the package root from its public entry (deep imports and package.json are not exported;
	// the product code therefore only ever uses public theme tokens). Snapshot-only, lazy.
	const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const { theme: liveTheme } = await import(pathToFileURL(join(piEntry, "..", "modes", "interactive", "theme", "theme.js")).href);
	const h = create({ realTheme: liveTheme, base });
		h.resize(22);
		h.select("const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));");
		const opened = h.open();
		h.key("what does NaN do here"); h.key("\r");
		await h.flush();
		const page = { dark: "#17181c", light: "#f4f4f5" }[name];
		const fg = { dark: "#e3e4e8", light: "#2a2b2f" }[name];
		panels.push(`<div class="term"><div class="bar">${name}</div><pre style="--bg:${page};--fg:${fg}">${h.rawScreen().map(cells).join("\n")}</pre></div>`);
		h.key("\x1b"); h.key("\x1b");
		await opened;
	}
	writeFileSync("/tmp/ask-selection-snapshot.html", `<meta charset="utf-8"><style>body{margin:0;padding:16px;background:#000;font-family:"JetBrains Mono","Cascadia Mono",Menlo,monospace;display:grid;grid-template-columns:1fr 1fr;gap:16px}
.term{border-radius:8px;overflow:hidden}.bar{font:12px sans-serif;color:#999;background:#222;padding:4px 10px}pre{margin:0;padding:12px 14px;line-height:1.3;font-size:14px;background:var(--bg);color:var(--fg)}span{white-space:pre}</style><body>${panels.join("")}</body>`);
});

test("after the terminal was too small, enlarging it lets blank Enter suggest a question again", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.resize(8);
	h.key("\r");
	await h.flush();
	assert.equal(h.requests.length, 0, "nothing is sent while the source cannot be shown");
	assert.ok(h.screen().some((line) => line.includes("Terminal too small")), "the user is told why");
	// The user follows the advice: enlarge the terminal, press Enter again.
	h.resize(30);
	h.bounds();
	h.key("\r");
	await h.flush();
	assert.ok(h.screen().some((line) => line.includes("Explain this passage")), "the suggestion appears once the source is visible again");
	assert.equal(h.requests.length, 0, "still step 1: nothing is sent yet");
	h.key("\r");
	await h.flush();
	assert.equal(h.requests.length, 1, "the second Enter sends it");
	h.key("\x1b");
	await opened;
});

test("after a failed first request, blank Enter offers the suggestion again", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	// The first request fails (a provider error), which leaves an error line in the box.
	h.behaviours.push(() => (async function* () { throw new Error("provider down"); })());
	h.key("q"); h.key("\r");
	await h.flush();
	assert.ok(h.screen().some((line) => line.includes("Request failed")), "the failure is shown");
	h.key("\r");
	await h.flush();
	assert.ok(h.screen().some((line) => line.includes("Enter to send")), "blank Enter is not dead after an error");
	h.key("\x1b");
	h.key("\x1b");
	await opened;
});

test("the thinking level list follows the model: switching from main to fast drops xhigh and max", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	// Alt+T opens the tier picker for the current model (main: every tier).
	h.key("\x1bt");
	h.bounds();
	let body = h.screen().slice(h.bounds().row + 1, h.bounds().row + h.bounds().height - 1).join("\n");
	assert.ok(body.includes("provider default"), "the provider default is offered");
	assert.ok(body.includes("xhigh") && body.includes("max"), "main supports the extended tiers");
	h.key("\x1b"); // cancel
	// Switch the model to fast, which lacks xhigh/max, then open the picker again.
	h.key("\x1bm"); h.bounds(); h.key("\x1b[B"); h.key("\r"); await h.flush();
	h.key("\x1bt");
	h.bounds();
	body = h.screen().slice(h.bounds().row + 1, h.bounds().row + h.bounds().height - 1).join("\n");
	assert.ok(!body.includes("xhigh") && !body.includes("max"), "fast offers neither xhigh nor max");
	assert.ok(body.includes("high"), "the tiers it does support are still there");
	h.key("\x1b");
	h.key("\x1b");
	await opened;
});

test("a saved xhigh survives switching to a model without it: the request is clamped, not failed", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	// Pick xhigh on main.
	h.key("\x1bt"); h.bounds();
	h.key("xh"); h.key("\r"); // filter the list down to xhigh, then confirm
	await h.flush();
	assert.ok(h.notices.some((n) => n.includes("thinking level → xhigh")), JSON.stringify(h.notices));
	// Switch to fast (no xhigh) and ask: the request must go out with a tier fast supports.
	h.key("\x1bm"); h.bounds(); h.key("\x1b[B"); h.key("\r"); await h.flush();
	h.key("q"); h.key("\r");
	await h.flush();
	assert.equal(h.requests.length, 1, "the request is sent");
	const streamOptions = h.requests[0].streamOptions;
	assert.equal(streamOptions?.reasoning, "high", "xhigh was clamped to the nearest supported tier");
	h.key("\x1b");
	await opened;
});

test("Shift+Tab cycles the thinking level like pi, wrapping through the provider default", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	// main offers: default, off, minimal, low, medium, high, xhigh, max. Start (unset) counts as default.
	// Nine presses walk the whole list and wrap back to the start.
	const seen: string[] = [];
	for (let press = 0; press < 9; press++) {
		h.key("\x1b[Z");
		await h.flush();
	}
	for (const n of h.notices) { const m = /thinking level → (\w+)/.exec(n); if (m) seen.push(m[1]); }
	assert.deepEqual(seen, ["off", "minimal", "low", "medium", "high", "xhigh", "max", "default", "off"], "one full lap in pi's order, then wrapping");
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("demo/main · off")), "the title shows the active tier");
	h.key("\x1b");
	await opened;
});

test("the title shows no tier for the provider default, and Alt+T can select it directly", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("\x1b[Z"); h.key("\x1b[Z"); // default → off → minimal
	await h.flush();
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("demo/main · minimal")));
	h.key("\x1bt"); h.bounds();
	h.key("prov"); h.key("\r"); // pick "provider default"
	await h.flush();
	h.bounds();
	assert.ok(!h.screen().some((line) => /demo\/main · /.test(line)), "no tier is shown for the provider default");
	assert.ok(h.settings().thinkingLevel === "default", "the choice is persisted");
	h.key("\x1b");
	await opened;
});

test("Shift+Tab on a model without reasoning says so instead of cycling", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	// Put the no-reasoning model in scope and switch to it.
	h.behaviours.length = 0;
	h.key("\x1bm"); h.bounds(); h.key("demo/out"); h.key("\r"); await h.flush();
	h.key("\x1b[Z");
	await h.flush();
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("does not support thinking")), "the user is told why nothing happened");
	assert.ok(!h.notices.some((n) => n.includes("thinking level")), "nothing was changed or saved");
	h.key("\x1b");
	await opened;
});

// ---------- read-only tools ----------

/** A scripted model that calls one tool instead of answering. */
const toolCall = (name: string, args: Record<string, unknown>, id = "call_1") => async function* () {
	yield { type: "done", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" } };
};
const toolResults = (request: Request) => request.messages.filter((message) => message.role === "toolResult");
/** A scripted model that answers with one short line. */
const shortAnswer = (text: string) => async function* () {
	yield { type: "done", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } };
};
/** The content parts of a user message, whatever the declared union. */
const parts = (message: Request["messages"][number]): Array<{ type: string; text?: string; mimeType?: string }> => (Array.isArray(message.content) ? message.content as never : []);

test("tools: the model reads a file, the result goes back, and the transcript shows what was read", async () => {
	const h = create();
	h.write("notes.txt", "the answer is forty-two\n");
	h.select(selectedText);
	const opened = h.open();
	h.behaviours.push(toolCall("read", { path: "notes.txt" }), shortAnswer("The note says forty-two."));
	h.key("what does the note say"); h.key("\r");
	await h.waitFor(() => h.requests.length === 2);
	await h.flush();
	assert.equal(h.requests.length, 2, "one round for the tool call, one for the answer");
	assert.deepEqual(h.requests[0].request.tools?.map((tool) => tool.name), ["read", "list_dir", "grep"], "the model sees exactly the read-only tools");
	const [result] = toolResults(h.requests[1].request);
	assert.ok(result, "the tool result is fed back to the model");
	assert.match(JSON.stringify(result.content), /forty-two/);
	assert.equal(result.isError, false);
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("⤷ read notes.txt (line 1)")), "the transcript names the file that was read");
	assert.ok(h.screen().some((line) => line.includes("file tools on")), "the source preview says tools are on");
	h.key("\x1b");
	await opened;
});

test("tools: a refused path comes back as an error result and its contents never leave the machine", async () => {
	const h = create();
	h.write(".env", "TOKEN=hunter2\n");
	h.select(selectedText);
	const opened = h.open();
	h.behaviours.push(toolCall("read", { path: ".env" }));
	h.key("read the env file"); h.key("\r");
	await h.waitFor(() => h.requests.length === 2);
	const [result] = toolResults(h.requests[1].request);
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result.content), /Refused/);
	assert.ok(!JSON.stringify(h.requests).includes("hunter2"), "the secret itself is in no request");
	h.key("\x1b");
	await opened;
});

test("tools: the call budget holds when the model keeps calling", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	for (let i = 0; i < MAX_TOOL_CALLS + 2; i++) h.behaviours.push(toolCall("list_dir", {}, `call_${i}`));
	h.key("look around"); h.key("\r");
	await h.waitFor(() => h.requests.length === MAX_TOOL_CALLS + 2);
	await h.flush();
	assert.equal(h.requests.length, MAX_TOOL_CALLS + 2, `rounds stop at ${MAX_TOOL_CALLS + 2} requests`);
	const last = toolResults(h.requests[MAX_TOOL_CALLS + 1].request);
	assert.ok(last.some((result) => JSON.stringify(result.content).includes("budget exhausted")), "the ninth call is told the budget is gone");
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("Request failed: The model kept calling tools")), "a model that ignores the budget is cut off, not looped on");
	h.key("\x1b");
	await opened;
});

test("tools: turned off, the model gets no tools and cannot read anything", async () => {
	const h = create({ config: { tools: false } });
	h.write("notes.txt", "secret-ish\n");
	h.select(selectedText);
	const opened = h.open();
	h.key("q"); h.key("\r");
	await h.flush();
	assert.equal(h.requests[0].request.tools, undefined, "no tool definitions are sent");
	assert.ok(!JSON.stringify(h.requests[0].request.systemPrompt).includes("read-only tools"));
	h.key("\x1b");
	await opened;
});

// ---------- images ----------

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test("images: a question that names an image file sends it as an image block next to the text", async () => {
	const h = create();
	h.write("shot.png", PNG);
	h.select(selectedText);
	const opened = h.open();
	h.behaviours.push(shortAnswer("A screenshot."));
	h.key("what is in shot.png?"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	await h.flush();
	const first = h.requests[0].request.messages[0];
	assert.equal(first.role, "user");
	const image = parts(first).find((part) => part.type === "image");
	assert.ok(image && image.type === "image", "the image rides along with the first user message");
	assert.equal(image?.mimeType, "image/png");
	const textPart = parts(first).find((part) => part.type === "text");
	assert.match(textPart?.text ?? "", /<question>\nwhat is in\?\n<\/question>/, "the path itself is dropped from the text");
	assert.equal(h.requests[0]?.request.systemPrompt?.includes("attach images"), true, "the system prompt explains the image");
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("You: what is in [image]?")), "the transcript shows a marker instead of the path");
	h.key("\x1b");
	await opened;
});

test("images: with nothing selected, an image in the question is a valid source", async () => {
	// An empty session: with a last answer to ask about, that would be the default subject instead.
	const h = create({ branch: [] });
	h.write("shot.png", PNG);
	h.select(undefined);
	const opened = h.open();
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("Nothing selected")), "the overlay asks for text or an image");
	h.key("shot.png"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	await h.flush();
	assert.equal(h.requests.length, 1, "an attached image is enough to submit");
	const textPart = parts(h.requests[0].request.messages[0]).find((part) => part.type === "text")?.text ?? "";
	assert.match(textPart, /\[No text selection: the user attached 1 image to ask about\.\]/);
	assert.ok(!textPart.includes("<selection>"), "no empty selection block is sent");
	h.key("\x1b");
	await opened;
});

test("images: the paste key with no image on the clipboard says so instead of failing silently", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("\x1bv");
	// Reading the clipboard may shell out (powershell.exe on WSL, xclip elsewhere): give it time.
	await h.waitFor(() => h.screen().some((line) => line.includes("No image on the clipboard")) || h.screen().some((line) => line.includes("pi-clipboard")));
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("No image on the clipboard")), "the user learns why nothing was attached");
	h.key("\x1b");
	await opened;
});

// ---------- hide and restore ----------

test("hide: Alt+H hides the overlay without losing the chat; the opener brings it back", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("q"); h.key("\r");
	await h.flush();
	h.key("\x1bh");
	await h.flush();
	assert.equal(h.isHidden(), true, "the overlay is hidden, not closed");
	assert.equal(h.openCount(), 1);
	// Pressing the opener again restores the same overlay instead of opening a second one.
	await h.open();
	assert.equal(h.isHidden(), false, "the overlay is back");
	assert.equal(h.widget("ask-selection-hidden"), undefined, "the reminder line went away with the restore");
	assert.equal(h.openCount(), 1, "no second overlay was created");
	h.bounds();
	assert.ok(h.screen().some((line) => line.includes("Answer line")), "the earlier answer is still there");
	h.key("\x1b");
	await opened;
});

test("hidden: Alt+H is a toggle — the same key in the main editor brings the overlay back", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("\x1bh");
	await h.flush();
	assert.equal(h.isHidden(), true, "hidden from inside the overlay");
	// pi gives a focused overlay its keys first; hidden, the main editor sees Alt+H and fires the registered shortcut.
	assert.deepEqual(h.shortcutKeys(), ["alt+e", "alt+h"]);
	await h.shortcut("alt+h");
	await h.flush();
	assert.equal(h.isHidden(), false, "restored from the main editor");
	assert.equal(h.openCount(), 1, "no second overlay");
	assert.equal(h.widget("ask-selection-hidden"), undefined, "nothing left to remind about");
	// And the round trip can repeat.
	h.key("\x1bh");
	await h.flush();
	assert.equal(h.isHidden(), true);
	await h.shortcut("alt+h");
	await h.flush();
	assert.equal(h.isHidden(), false);
	h.key("\x1b");
	await opened;
});

test("hidden: the reminder line is there the whole time and names the key that restores", async () => {
	const h = create();
	assert.equal(h.widget("ask-selection-hidden"), undefined, "nothing is shown while nothing is hidden");
	h.select(selectedText);
	const opened = h.open();
	h.behaviours.push(shortAnswer("All said."));
	h.key("q"); h.key("\r");
	// Let the answer land before hiding: then it is an old answer, not a new one.
	await h.waitFor(() => h.screen().some((row) => row.includes("All said.")));
	h.key("\x1bh");
	await h.flush();
	const line = h.widget("ask-selection-hidden")?.join("\n") ?? "";
	assert.equal(h.widgetPlacement("ask-selection-hidden"), "aboveEditor", "where the eye goes before typing");
	assert.ok(line.includes("ask hidden"), line);
	assert.ok(line.includes("1 answer"), line);
	assert.ok(line.includes("Alt+H restores"), line);
	await h.open();
	assert.equal(h.widget("ask-selection-hidden"), undefined, "gone once the overlay is back");
	h.key("\x1b");
	await opened;
});

test("hidden: the reminder follows the hidden chat — answering, then a new answer", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.behaviours.push(streamThenHang);
	h.key("slow question"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	h.key("\x1bh"); // hide while the answer streams
	await h.flush();
	let line = h.widget("ask-selection-hidden")?.join("\n") ?? "";
	assert.ok(line.includes("answering…"), line);
	assert.ok(!/\d+ answer|new answer/.test(line), `no stale count while answering: ${line}`);
	// The overlay is hidden, so the only way forward is the request finishing; end it the way the overlay would.
	h.requests[0].signal?.dispatchEvent(new Event("abort"));
	await h.waitFor(() => !(h.widget("ask-selection-hidden")?.join("").includes("answering") ?? true));
	line = h.widget("ask-selection-hidden")?.join("\n") ?? "";
	assert.ok(line.includes("✔ new answer"), line);
	await h.shortcut("alt+h");
	await h.flush();
	assert.equal(h.isHidden(), false);
	h.key("\x1b");
	await opened;
});

test("hidden: a click on the reminder line restores the overlay", async () => {
	const h = create();
	h.select(selectedText);
	const opened = h.open();
	h.key("\x1bh");
	await h.flush();
	assert.equal(h.isHidden(), true);
	const component = h.widgetComponent("ask-selection-hidden");
	assert.ok(component, "the reminder is a component, so it can take the click");
	// A drag over the line must not count; only a click does.
	assert.equal(component.handleMouse({ type: "drag", button: "left", x: 3, y: 0 }), undefined);
	assert.equal(h.isHidden(), true);
	assert.deepEqual(component.handleMouse({ type: "click", button: "left", x: 3, y: 0 }), { handled: true });
	await h.flush();
	assert.equal(h.isHidden(), false, "restored by the click");
	assert.equal(h.widget("ask-selection-hidden"), undefined);
	h.key("\x1b");
	await opened;
});

test("hidden: Alt+H with nothing hidden explains itself instead of doing nothing silently", async () => {
	const h = create();
	await h.shortcut("alt+h");
	assert.ok(h.notices.some((notice) => notice.includes("nothing is hidden") && notice.includes("Alt+E")), JSON.stringify(h.notices));
	assert.equal(h.openCount(), 0, "it is not an opener");
});

// ---------- subjects, code-only insert, tokens, error advice, reminder preview, first-run hint ----------

/** A session with something to ask about on every level: a question, an answer, a failed tool run. */
const richBranch = [
	{ type: "message", message: { role: "user", content: [{ type: "text", text: "why did the build fail?" }] } },
	{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "The fix is to retry after refreshing the token." }] } },
	{ type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "$ npm test\nFAIL test/a.ts" }], isError: true } },
];
const userTexts = (request: Request) => request.messages.filter((message) => message.role === "user").map((message) => (message.content as Array<{ text?: string }>).map((part) => part.text ?? "").join(""));
const errored = (text: string) => async function* () {
	yield { type: "error", reason: "error", error: { role: "assistant", content: [{ type: "text", text }], stopReason: "error" } };
};

test("subjects: nothing selected, the last answer is the subject; Tab moves to the last tool output and the next question carries it", async () => {
	const h = create({ branch: richBranch });
	h.behaviours.push(shortAnswer("first"));
	const opened = h.open();
	h.bounds();
	let screen = h.screen().join("\n");
	assert.match(screen, /「The fix is to retry after refresh/, "the default subject is previewed");
	assert.match(screen, /subject: last answer · Tab: last tool result \(bash\)/, "the line says what it is and what Tab gives next");
	assert.match(screen, /sent: last answer \+ chat background \(~\d+ tokens\)/, "the request's size is estimated before Enter");
	// Two Enters: suggest, then send — about the last answer.
	h.key("\r"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	await h.waitFor(() => h.screen().some((line) => line.includes("first")));
	const firstText = userTexts(h.requests[0].request)[0];
	assert.match(firstText, /<selection source="last answer">/);
	assert.doesNotMatch(firstText, /\[assistant · the selected passage is from this message\]/, "the subject's own message is not repeated in the background");
	h.key("\t");
	await h.flush();
	screen = h.screen().join("\n");
	assert.match(screen, /「\$ npm test/, "the preview follows the subject");
	assert.match(screen, /subject: last tool result \(bash\) · Tab: last answer/, "Tab wraps around");
	h.behaviours.push(shortAnswer("second"));
	h.key("what went wrong?"); h.key("\r");
	await h.waitFor(() => h.requests.length === 2);
	await h.flush();
	const [firstRequest, secondRequest] = h.requests.map((entry) => entry.request);
	assert.equal(userTexts(secondRequest)[0], userTexts(firstRequest)[0], "the first message is byte-identical: the prefix cache still hits");
	assert.equal(secondRequest.systemPrompt, firstRequest.systemPrompt, "so is the system prompt");
	assert.match(userTexts(secondRequest).at(-1) ?? "", /<selection source="last tool result: bash">\n\$ npm test\nFAIL test\/a\.ts\n<\/selection>\n\nwhat went wrong\?$/, "the question about something else carries that passage itself, then the plain question");
	// Tab once more is a dead end worth saying, not silence: here it wraps, so the subject line is still there.
	h.key("\x1b");
	await opened;
});

test("subjects: a selection is the subject, its whole message one Tab away; a pasted passage leads Tab back to the transcript", async () => {
	const h = create({ branch: richBranch });
	h.select("refreshing the token");
	const opened = h.open();
	h.bounds();
	assert.match(h.screen().join("\n"), /subject: selection · Tab: whole message/, "the whole message is offered because the selection is part of it");
	h.key("\x1b");
	await opened;

	const p = create({ branch: richBranch });
	const pasted = p.open();
	p.bounds();
	p.key("\x1b[200~pasted from a browser\nsecond line\x1b[201~");
	await p.flush();
	assert.match(p.screen().join("\n"), /「pasted from a browser/, "the pasted passage replaces the default subject");
	assert.match(p.screen().join("\n"), /subject: pasted text · Tab: last answer/, "the transcript subjects stay reachable");
	assert.match(p.screen().join("\n"), /sent: passage \+ this chat only \(~\d+ tokens\)/, "no background for pasted text");
	p.key("\t");
	await p.flush();
	assert.match(p.screen().join("\n"), /subject: last answer · Tab: last tool result/, "Tab moves on from the pasted text");
	p.key("\x1b");
	await pasted;
});

test("subjects: an image attached without choosing a subject is asked about on its own", async () => {
	const h = create({ branch: richBranch });
	h.write("shot.png", PNG);
	const opened = h.open();
	h.bounds();
	assert.match(h.screen().join("\n"), /subject: last answer/, "the default is there to be seen");
	h.key("shot.png"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	const first = userTexts(h.requests[0].request)[0];
	assert.doesNotMatch(first, /<selection/, "the last answer is not silently attached to a question about a screenshot");
	assert.match(first, /\[No text selection: the user attached 1 image/);
	assert.match(String(h.requests[0].request.systemPrompt), /pasted a passage/);
	h.key("\x1b");
	await opened;
});

test("insert: when the last answer has a fenced block, Ctrl+E offers just the code and inserts it without prose", async () => {
	const h = create();
	h.behaviours.push(shortAnswer("Here you go:\n```ts\nconst a = 1;\nconst b = 2;\n```\nThat is all."));
	h.select(selectedText);
	const opened = h.open();
	h.key("\r"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	await h.waitFor(() => h.screen().some((line) => line.includes("const a = 1")));
	h.key("\x05");
	h.bounds();
	const body = h.screen().slice(h.bounds().row + 1);
	assert.ok(body.some((line) => line.includes("the code in the last answer")), "the choice exists");
	h.key("\x1b[B"); h.key("\r");
	await opened;
	assert.deepEqual(h.pasted, ["const a = 1;\nconst b = 2;"], "just the code, no intro, no prose");
	// Without a fenced block the choice is not offered.
	const plain = create();
	plain.behaviours.push(shortAnswer("No code in this one."));
	plain.select(selectedText);
	const second = plain.open();
	plain.key("\r"); plain.key("\r");
	await plain.waitFor(() => plain.requests.length === 1);
	await plain.flush();
	plain.key("\x05");
	plain.bounds();
	assert.ok(!plain.screen().some((line) => line.includes("the code in the last answer")));
	plain.key("\x1b"); // closes the menu
	plain.key("\x1b"); // closes the overlay
	await second;
});

test("errors: a provider error keeps its own words and gains one line of advice", async () => {
	const h = create();
	h.behaviours.push(errored("400 image_url: this model does not support image input"));
	h.select(selectedText);
	const opened = h.open();
	h.key("\r"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	// Both lines wrap in a 50-column box: read the text without the frame and match across the wrap.
	const flat = () => h.screen().join(" ").replace(/[│┃]/g, " ");
	await h.waitFor(() => /does not support image\s+input/.test(flat()));
	assert.match(flat(), /This model may not accept images\.\s+Alt\+M/, "the advice names the key that fixes it");
	h.key("\x1b");
	await opened;
});

test("usage: the provider's token counts show under the answer when it reports them", async () => {
	const h = create();
	h.behaviours.push(() => (async function* () {
		yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input: 1234, output: 340, cacheRead: 1000, cacheWrite: 0 }, stopReason: "stop" } };
	})());
	h.select(selectedText);
	const opened = h.open();
	h.key("\r"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	await h.waitFor(() => h.screen().some((line) => line.includes("Done.")));
	assert.ok(h.screen().some((line) => line.includes("~1.2k in (~1k of it cached) · ~340 out")), h.screen().join("\n"));
	h.key("\x1b");
	await opened;
});

test("reminder: while hidden, the line shows the first line of the new answer; a failed request says so", async () => {
	const h = create();
	h.behaviours.push(streamThenHang);
	h.select(selectedText);
	const opened = h.open();
	h.key("\r"); h.key("\r");
	await h.waitFor(() => h.requests.length === 1);
	h.key("\x1bh"); // hide while the answer streams
	await h.flush();
	h.requests[0].signal?.dispatchEvent(new Event("abort"));
	await h.waitFor(() => (h.widget("ask-selection-hidden")?.join("") ?? "").includes("new answer"));
	assert.match(h.widget("ask-selection-hidden")?.join("") ?? "", /✔ new answer: Partial answer/, "a glance without restoring");
	// The next request fails while hidden: it waits for the cancel and then reports an error, so the
	// overlay is hidden when the answer lands.
	h.behaviours.push(() => async function* (signal?: AbortSignal) {
		await new Promise<void>((resolve) => { if (!signal || signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
		yield { type: "error", reason: "error", error: { role: "assistant", content: [{ type: "text", text: "503 service unavailable" }], stopReason: "error" } };
	}());
	await h.shortcut("alt+h");
	await h.flush();
	h.key("again"); h.key("\r");
	await h.waitFor(() => h.requests.length === 2);
	h.key("\x1bh");
	await h.flush();
	h.requests[1].signal?.dispatchEvent(new Event("abort"));
	await h.waitFor(() => (h.widget("ask-selection-hidden")?.join("") ?? "").includes("request failed"));
	const line = h.widget("ask-selection-hidden")?.join("") ?? "";
	assert.match(line, /⚠ request failed/);
	assert.doesNotMatch(line, /Partial answer/);
	await h.shortcut("alt+h");
	await h.flush();
	h.key("\x1b");
	await opened;
});
