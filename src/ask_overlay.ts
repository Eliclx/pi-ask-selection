/**
 * 划词提问的浮层：选中片段预览 + 可滚动的多轮问答区 + 输入框 + 模型切换列表。
 * 只负责渲染和按键；模型请求、配置写入由 index.ts 注入（回调）。
 *
 * 为什么自己做滚动而不用 pi 的 ScrollView：pi 的浮层是 component.render(width) 直接贴屏，
 * 不经过布局引擎，ScrollView 的视口裁剪 / 滚动条 / 滚轮路由在浮层里都不会生效。
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getMarkdownTheme, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, Focusable, SelectItem, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Input, Markdown, SelectList, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { textOf, type Exchange } from "./context_builder.ts";
import { readPastedSelection } from "./selection.ts";
import { displayQuestion, extractImagePaths } from "./question_images.ts";
import { formatModelRef, parseModelSpec, type ModelRef } from "./config.ts";
import { paintBackground } from "./surface_paint.ts";
import { nextThinkingChoice, thinkingChoiceFromValue, thinkingOptions, thinkingLabel, type ThinkingChoice } from "./thinking_level.ts";
import type { Model } from "@earendil-works/pi-ai";
import type { KeyId } from "@earendil-works/pi-tui";
import {
	fitHeight,
	maxScrollTop,
	canPreviewSource,
	overlayMaxHeight,
	scrollbarThumb,
	scrollBy as scrollGeometryBy,
	scrollTo as scrollGeometryTo,
	settleScroll,
	type ScrollGeometry,
} from "./overlay_geometry.ts";

export interface AskOverlayDeps {
	tui: TUI;
	theme: Theme;
	/** 选中片段；没检测到时为空串 */
	selection: string;
	hasBackground: boolean;
	/** 标题栏拖动后的目标左上角；实际位置由 Pi 限位 */
	onMove: (row: number, col: number) => void;
	/** 当前解释模型；标题行常驻显示 */
	model: ModelRef;
	/** Alt+M 可切换的模型列表 */
	models: ReadonlyArray<ModelRef>;
	/** Resolves a model ref to pi's own model record, which knows which thinking levels it supports. */
	lookupModel: (model: ModelRef) => Pick<Model<never>, "reasoning" | "thinkingLevelMap"> | undefined;
	/** Current reasoning tier for the explanation model. */
	thinking: ThinkingChoice | undefined;
	/** Keys that cycle the tier, read from pi's own `app.thinking.cycle` binding so user remaps are honoured. */
	thinkingCycleKeys: readonly KeyId[];
	/** Shortcut that opens the tier picker (configured, like the opener shortcut). */
	thinkingShortcut: KeyId;
	/** The user changed the reasoning tier; returns whether the change was accepted. */
	onThinkingChange: (choice: ThinkingChoice) => boolean;
	/** The user switched the model inside the overlay. */
	onModelChange: (model: ModelRef) => boolean;
	/** Read-only file tools are available to the model; the source preview says so. */
	toolsEnabled: boolean;
	/** The configured image-paste key; shown in hints. */
	imagePasteShortcut: KeyId;
	/** Keys that paste an image from the clipboard: the configured one plus pi's own paste-image binding. */
	imagePasteKeys: readonly KeyId[];
	/** Stores the clipboard image as a file and returns its path; undefined when there is no image or pasting is unavailable. */
	pasteImage: () => Promise<string | undefined>;
	/** The working directory that image paths in the question resolve against. */
	cwd: string;
	/** Shortcut that hides the overlay without closing it; the opener brings it back. */
	minimizeShortcut: KeyId;
	/** The user hid the overlay. */
	onMinimize: () => void;
	/** Start one explanation request. `onText` receives the full text so far; `onActivity` reports each tool call as a short line; resolves the model's raw message (the partial one, marked aborted, when cancelled). */
	ask: (selection: string, question: string, signal: AbortSignal, onText: (text: string) => void, onActivity: (line: string) => void) => Promise<AssistantMessage>;
	/** The user chose what to carry back into the main editor. */
	onInsert: (text: string) => void;
	onClose: () => void;
}

type Phase = "idle" | "streaming";
const QUICK_QUESTION = "Explain this passage in plain language, with a short example if that helps. Reply in the language of the passage.";

/**
 * 打开模型列表的键。不用 Ctrl+M：终端遗留编码里 Ctrl+M 就是回车，按下去会把半截问题发出去。
 * Alt+M 没有歧义，而且和触发键 Alt+A 是一家人。
 */
const MODEL_PICKER_KEY = "alt+m";
const MODEL_PICKER_LABEL = "Alt+M";
const THINKING_PICKER_LABEL = "Alt+T";
/** 这些键在模型列表里由列表自己处理（导航 / 确认），其余键进过滤输入框 */
const PICKER_LIST_KEYS = ["up", "down", "pageUp", "pageDown", "return", "enter"] as const;
const TOO_SMALL_ERROR = "Terminal too small to show the source preview; enlarge the window and retry";
type InsertChoice = "last" | "all" | "with-source";
const INSERT_CHOICES: readonly InsertChoice[] = ["last", "all", "with-source"];
const INSERT_LABELS: Record<InsertChoice, string> = {
	"last": "last answer only",
	"all": "the whole exchange",
	"with-source": "the whole exchange + the source passage",
};

/** "alt+h" → "Alt+H", for hints that name a configured key. */
function keyLabel(key: string): string {
	return key.split("+").map((part) => (part === "alt" || part === "ctrl" || part === "shift" ? part[0].toUpperCase() + part.slice(1) : part.toUpperCase())).join("+");
}

const SELECTION_PREVIEW_LINES = 3;
const CHROME_ROWS = 3; // 标题、输入、快捷键提示
const MARKDOWN_CACHE_MAX = 40;
/** 滚动条占用：1 列轨道 + 1 列间隔 */
const SCROLLBAR_COLS = 2;
/** 输入框前缀"❯ "的显示宽度 */
const INPUT_PROMPT_WIDTH = 2;
/** 浮层内的左边距：边框 1 列 + 空格 1 列（鼠标坐标换算用） */
const INNER_LEFT_COLS = 2;

export class AskOverlay implements Component, Focusable {
	/** Focusable：TUI 写入，render 时传给子 Input（IME 光标定位依赖它） */
	focused = false;

	private readonly deps: AskOverlayDeps;
	private readonly input = new Input();
	private selection: string;
	private readonly history: Exchange[] = [];
	private model: ModelRef;
	private currentQuestion = "";
	private streaming = "";
	private phase: Phase = "idle";
	private errorText = "";
	private controller: AbortController | null = null;
	private readonly markdownCache = new Map<string, { width: number; lines: string[] }>();
	private view: { width: number; rows: number; focused: boolean; lines: string[] } | null = null;
	/** 问答区滚动状态；geometry 在每次 layout 后更新，供按键 / 滚轮使用 */
	private scrollTop = 0;
	private followingEnd = true;
	private geometry: ScrollGeometry = { contentHeight: 0, viewportHeight: 0, scrollTop: 0 };
	/** 问答区在浮层内的起始行号（框头是第 0 行）；鼠标坐标换算用 */
	private viewportRow = 0;
	/** 模型选择列表；非 null 表示正在选模型 */
	private picker: SelectList | null = null;
	private pickerCapacity = 0;
	private pickerItems: SelectItem[] = [];
	/** What the open picker is for; the model picker and the insert menu share one SelectList. */
	private pickerKind: "model" | "insert" | "thinking" = "model";
	/** Current reasoning tier, kept in sync with the host after each accepted change. */
	private thinking: ThinkingChoice | undefined;
	private pickerInitial = "";
	/** 打开列表前输入框里的半截问题，关列表时还回去 */
	private savedInput = "";
	private titleGrab: { x: number; y: number } | undefined;
	/** 已发出取消但请求还没收尾；此时再按 Esc 直接关框 */
	private abortRequested = false;
	/** The quick-explain question is sitting in the input box, waiting to be sent or edited. */
	private prefilled = false;
	/** When the current request started; drives the elapsed-time indicator. */
	private startedAt: number | undefined;
	private elapsedTimer: ReturnType<typeof setInterval> | undefined;
	/** Tool activity of the request in flight, shown as muted lines above the answer. */
	private pendingNotes: string[] = [];
	/** Width of the last layout; the title bar's hide label is hit-tested against it. */
	private lastWidth = 0;

	constructor(deps: AskOverlayDeps) {
		this.deps = deps;
		this.model = deps.model;
		this.thinking = deps.thinking;
		this.selection = deps.selection;
	}

	handleInput(data: string): void {
		if (this.picker) {
			this.handlePickerInput(data);
			return;
		}
		if (this.deps.imagePasteKeys.some((key) => matchesKey(data, key))) {
			void this.handlePasteImage();
			return;
		}
		if (matchesKey(data, this.deps.minimizeShortcut)) {
			this.deps.onMinimize();
			return;
		}
		if (!this.selection) {
			const pasted = readPastedSelection(data);
			if (pasted) {
				this.selection = pasted;
				this.errorText = "";
				this.refresh();
				this.deps.tui.requestRender();
				return;
			}
		}
		if (matchesKey(data, "escape")) {
			this.handleEscape();
			return;
		}
		if (matchesKey(data, "ctrl+e")) {
			this.handleInsert();
			return;
		}
		if (matchesKey(data, "return") || matchesKey(data, "enter")) {
			this.handleSubmit();
			return;
		}
		if (this.deps.thinkingCycleKeys.some((key) => matchesKey(data, key))) {
			this.cycleThinking();
			return;
		}
		if (matchesKey(data, this.deps.thinkingShortcut)) {
			this.openThinkingPicker();
			return;
		}
		if (matchesKey(data, MODEL_PICKER_KEY)) {
			this.openPicker();
			return;
		}
		if (this.handleScrollKey(data)) return;
		if (this.prefilled && !matchesKey(data, "return") && !matchesKey(data, "enter")) {
			// Any edit drops the suggestion; the keystroke then goes to the (empty) box as a fresh question.
			this.prefilled = false;
			this.refresh();
		}
		this.input.handleInput(data);
		this.refresh();
	}

	/** 标题栏负责移动窗口；列表和问答区保留各自的鼠标操作。 */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const titleDrag = this.handleTitleDrag(event);
		if (titleDrag) return titleDrag;
		if (this.picker) {
			if (event.type !== "wheel" && event.y < this.viewportRow) return undefined;
			const result = this.picker.handleMouse({ ...event, x: event.x - INNER_LEFT_COLS, y: event.y - this.viewportRow });
			this.refresh();
			this.deps.tui.requestRender();
			return result ? { handled: true } : undefined;
		}
		if (event.type !== "wheel") return undefined;
		const delta = event.wheelDelta ?? 0;
		if (delta !== 0) this.applyPosition(scrollGeometryBy(this.geometry, delta));
		return { handled: true };
	}

	private handleTitleDrag(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.deps.tui.mode !== "fullscreen") return undefined;
		if (event.type === "press") {
			this.titleGrab = undefined;
			if (event.button === "left" && event.y === 0 && event.height >= CHROME_ROWS) {
				// The "hide" label at the right end of the title bar is a button.
				const hide = this.hideHint();
				if (hide && event.x >= this.lastWidth - 1 - hide.length) {
					this.deps.onMinimize();
					return { handled: true, render: false };
				}
				this.titleGrab = { x: event.x, y: event.y };
				return { capture: true, render: false };
			}
		}
		if (!this.titleGrab) return undefined;
		if (event.type === "drag" && event.button === "left") {
			// screenX/Y 是屏幕坐标；扣除抓取偏移，拖动时标题不会跳到指针左上角。
			this.deps.onMove(event.screenY - this.titleGrab.y, event.screenX - this.titleGrab.x);
			return { handled: true, render: true };
		}
		if (event.type === "release") {
			this.titleGrab = undefined;
			return { handled: true, render: false };
		}
		return undefined;
	}

	/**
	 * The box is drawn on an opaque surface so the transcript behind it never shows through. The
	 * background has to be re-applied per visible run because the compositor and the box's own
	 * components emit SGR resets that would drop a background wrapped around the whole line.
	 */
	render(width: number): string[] {
		const rows = this.terminalRows();
		if (this.view?.width === width && this.view.rows === rows && this.view.focused === this.focused) return this.view.lines;
		const th = this.deps.theme;
		const lines = this.layout(width, rows).map((line) => paintBackground(line, "customMessageBg", width, (token, text) => th.bg(token, text)));
		this.view = { width, rows, focused: this.focused, lines };
		return lines;
	}

	invalidate(): void {
		this.markdownCache.clear();
		this.view = null;
	}

	dispose(): void {
		this.stopTimer();
		this.controller?.abort();
	}

	/** Re-render once a second while waiting, so the elapsed time stays honest. */
	private startTimer(): void {
		this.stopTimer();
		this.startedAt = Date.now();
		this.elapsedTimer = setInterval(() => {
			if (this.phase !== "streaming") return;
			this.view = null;
			this.deps.tui.requestRender();
		}, 1000);
		this.elapsedTimer.unref?.();
	}

	private stopTimer(): void {
		if (this.elapsedTimer) clearInterval(this.elapsedTimer);
		this.elapsedTimer = undefined;
		this.startedAt = undefined;
	}

	// ---------- 按键处理 ----------

	/** Esc：流式回答中 = 取消本次请求（保留已收到的部分）；否则关闭 */
	private handleEscape(): void {
		if (this.phase === "streaming") {
			if (this.abortRequested) {
				// 提供方没有响应取消：不要把用户锁在框里
				this.deps.onClose();
				return;
			}
			this.abortRequested = true;
			this.controller?.abort();
			return;
		}
		this.deps.onClose();
	}

	private handleSubmit(): void {
		if (this.phase === "streaming") return;
		if (!this.hasSource()) return; // Wait for an explicit paste or image; never submit an empty source.
		// Compute this here instead of trusting the last repaint: the terminal may have been
		// resized since. Never send a source the user cannot see.
		if (!canPreviewSource(this.terminalRows(), CHROME_ROWS)) {
			// Too small to show the preview: never send a source the user cannot see.
			this.errorText = TOO_SMALL_ERROR;
			this.refresh();
			this.deps.tui.requestRender();
			return;
		}
		const typed = this.input.getValue().trim();
		// Blank Enter on the first turn offers the suggested question. Do this even after an error:
		// the error stays visible until the user acts, and a dead Enter while the hint says
		// "Enter to explain" is the worst outcome. The source guard above still applies.
		if (!typed && !this.prefilled && this.history.length === 0) {
			this.errorText = "";
			// Step 1 of the quick explain: show the suggested question above the box so it can be read in full.
			this.prefilled = true;
			this.refresh();
			this.deps.tui.requestRender();
			return;
		}
		const question = typed || (this.prefilled ? QUICK_QUESTION : "");
		if (!question) return;
		this.prefilled = false;
		this.input.setValue("");
		this.errorText = "";
		this.streaming = "";
		this.currentQuestion = question;
		this.phase = "streaming";
		this.abortRequested = false;
		this.startTimer();
		// A new question is read from the bottom: resume following the end.
		this.followingEnd = true;
		const controller = new AbortController();
		this.controller = controller;
		this.refresh();
		this.deps.tui.requestRender();

		const notes: string[] = [];
		this.pendingNotes = notes;
		void this.deps
			.ask(this.selection, question, controller.signal, (text) => {
				this.streaming = text;
				this.refresh();
				this.deps.tui.requestRender();
			}, (line) => {
				notes.push(line);
				this.refresh();
				this.deps.tui.requestRender();
			})
			.then((answer) => {
				this.history.push({ question, answer, notes: notes.length ? notes : undefined });
			})
			.catch((error: unknown) => {
				this.errorText = `Request failed: ${error instanceof Error ? error.message : String(error)}`;
			})
			.finally(() => {
				if (this.controller === controller) this.controller = null;
				this.phase = "idle";
				this.abortRequested = false;
				this.stopTimer();
				this.streaming = "";
				this.pendingNotes = [];
				this.refresh();
				this.deps.tui.requestRender();
			});
	}

	/** Shift+Tab (pi's own cycle key): step to the next tier. Like pi, a model without reasoning says so instead of cycling. */
	private cycleThinking(): void {
		const record = this.deps.lookupModel(this.model);
		const options = thinkingOptions(record ?? { reasoning: false });
		if (options.length <= 2 && !record?.reasoning) {
			// Only "default" and "off" are meaningful: nothing to cycle through.
			this.errorText = "Current model does not support thinking";
			this.refresh();
			this.deps.tui.requestRender();
			return;
		}
		const next = nextThinkingChoice(record ?? { reasoning: false }, this.thinking);
		if (this.deps.onThinkingChange(next)) this.thinking = next;
		this.refresh();
		this.deps.tui.requestRender();
	}

	/** Alt+T: choose the reasoning tier. The list is derived from the *current* model, so it changes with the model. */
	private openThinkingPicker(): void {
		const record = this.deps.lookupModel(this.model);
		// Without a model record (unknown provider) fall back to a model with no reasoning: only "off".
		this.pickerItems = thinkingOptions(record ?? { reasoning: false }).map((option) => ({ value: option.value, label: option.label }));
		this.pickerKind = "thinking";
		// The picker's initial selection is the current choice, expressed as a picker value.
		this.pickerInitial = this.thinking && this.thinking !== "default" ? this.thinking : "provider default";
		this.savedInput = this.input.getValue();
		this.input.setValue("");
		this.resizePicker(this.pickerCapacity);
		this.errorText = "";
		this.refresh();
		this.deps.tui.requestRender();
	}

	/** Ctrl+E: ask how much of the side chat to carry back into the main editor. */
	private handleInsert(): void {
		if (this.history.length === 0) return;
		this.pickerKind = "insert";
		this.pickerItems = INSERT_CHOICES.map((choice) => ({ value: choice, label: INSERT_LABELS[choice] }));
		this.pickerInitial = "last";
		this.savedInput = this.input.getValue();
		this.input.setValue("");
		this.resizePicker(this.pickerCapacity);
		this.errorText = "";
		this.refresh();
		this.deps.tui.requestRender();
	}

	private insertIntoEditor(choice: InsertChoice): void {
		const format = (exchange: Exchange): string => `Q: ${exchange.question}\nA: ${textOf(exchange.answer)}`;
		let body: string;
		if (choice === "last") body = format(this.history[this.history.length - 1]);
		else if (choice === "all") body = this.history.map(format).join("\n\n");
		else body = `${this.selection || "(an attached image)"}\n\n${this.history.map(format).join("\n\n")}`;
		// "last"/"all" deliberately do not quote the passage; the user chose not to carry it back.
		const intro = choice === "with-source" ? `About this passage:\n` : `Side notes from the ask-selection overlay (${this.history.length} turn${this.history.length === 1 ? "" : "s"}):\n`;
		this.deps.onInsert(`${intro}${body}`);
		this.deps.onClose();
	}

	/** 问答区滚动键：↑↓ 一行，PgUp/PgDn 一页，Ctrl+Home/End 到顶/到底（Home/End 留给输入框移动光标） */
	private handleScrollKey(data: string): boolean {
		const viewport = this.geometry.viewportHeight;
		if (matchesKey(data, "pageUp")) return this.applyPosition(scrollGeometryBy(this.geometry, -viewport));
		if (matchesKey(data, "pageDown")) return this.applyPosition(scrollGeometryBy(this.geometry, viewport));
		if (matchesKey(data, "up")) return this.applyPosition(scrollGeometryBy(this.geometry, -1));
		if (matchesKey(data, "down")) return this.applyPosition(scrollGeometryBy(this.geometry, 1));
		if (matchesKey(data, "ctrl+home")) return this.applyPosition(scrollGeometryTo(this.geometry, 0));
		if (matchesKey(data, "ctrl+end")) {
			return this.applyPosition(scrollGeometryTo(this.geometry, maxScrollTop(this.geometry.contentHeight, viewport)));
		}
		return false;
	}

	/** 应用新滚动位置；没变化就不重绘（按键仍算已处理） */
	private applyPosition(next: ReturnType<typeof scrollGeometryBy>): boolean {
		if (next.scrollTop !== this.scrollTop || next.followingEnd !== this.followingEnd) {
			this.scrollTop = next.scrollTop;
			this.followingEnd = next.followingEnd;
			this.geometry = next;
			this.view = null;
			this.deps.tui.requestRender();
		}
		return true;
	}

	// ---------- 模型列表 ----------

	private openPicker(): void {
		this.pickerItems = this.deps.models.map((ref) => ({ value: formatModelRef(ref), label: formatModelRef(ref) }));
		if (this.pickerItems.length === 0) {
			this.errorText = "No models to choose from: no provider has credentials configured";
			this.refresh();
			this.deps.tui.requestRender();
			return;
		}
		this.pickerKind = "model";
		this.pickerInitial = formatModelRef(this.model);
		this.savedInput = this.input.getValue();
		this.input.setValue("");
		this.resizePicker(this.pickerCapacity);
		this.errorText = "";
		this.refresh();
		this.deps.tui.requestRender();
	}

	private resizePicker(capacity: number): void {
		if (this.picker && capacity === this.pickerCapacity) return;
		const selected = this.picker?.getSelectedItem()?.value ?? this.pickerInitial;
		const query = this.input.getValue();
		// Leave one row for the SelectList page indicator when there is room; with one row, show the item.
		const picker = new SelectList(this.pickerItems, Math.max(1, capacity - 1), getSelectListTheme());
		picker.setFilter(query);
		const matches = this.pickerItems.filter((item) => item.value.toLowerCase().startsWith(query.toLowerCase()));
		const current = matches.findIndex((item) => item.value === selected);
		if (current >= 0) picker.setSelectedIndex(current);
		picker.onSelect = (item) => {
			if (this.pickerKind === "thinking") {
				const choice = thinkingChoiceFromValue(item.value);
				if (this.deps.onThinkingChange(choice)) this.thinking = choice;
				this.closePicker();
				return;
			}
			if (this.pickerKind === "insert") {
				this.insertIntoEditor(item.value as InsertChoice);
				return; // insertIntoEditor closes the overlay
			}
			const ref = parseModelSpec(item.value);
			if (ref && this.deps.onModelChange(ref)) this.model = ref;
			this.closePicker();
		};
		this.picker = picker;
		this.pickerCapacity = capacity;
	}

	private closePicker(): void {
		this.picker = null;
		this.input.setValue(this.savedInput);
		this.refresh();
		this.deps.tui.requestRender();
	}

	/** 列表打开时：Esc/Ctrl+C 关列表；导航和 Enter 给列表；其余进过滤框 */
	private handlePickerInput(data: string): void {
		const picker = this.picker;
		if (!picker) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.closePicker();
			return;
		}
		if (PICKER_LIST_KEYS.some((key) => matchesKey(data, key))) {
			picker.handleInput(data);
			this.refresh();
			this.deps.tui.requestRender();
			return;
		}
		this.input.handleInput(data);
		picker.setFilter(this.input.getValue());
		this.refresh();
		this.deps.tui.requestRender();
	}

	// ---------- 渲染 ----------

	private refresh(): void {
		this.view = null;
	}

	private terminalRows(): number {
		const rows = this.deps.tui.terminal.rows;
		return typeof rows === "number" && rows > 0 ? rows : 24;
	}

	private markdownLines(text: string, width: number): string[] {
		const key = `${width}\n${text}`;
		const cached = this.markdownCache.get(key);
		if (cached) return cached.lines;
		const lines = [...new Markdown(text, 0, 0, getMarkdownTheme()).render(width)];
		// 流式期间每个 delta 都是一个新 key，设个上限防止长回答撑爆缓存
		if (this.markdownCache.size >= MARKDOWN_CACHE_MAX) this.markdownCache.clear();
		this.markdownCache.set(key, { width, lines });
		return lines;
	}

	private layout(width: number, rows: number): string[] {
		const th = this.deps.theme;
		this.lastWidth = width;
		this.input.focused = this.focused;
		if (width < 8 || rows < CHROME_ROWS) return this.input.render(width);
		const innerWidth = width - 2;
		const textWidth = innerWidth - 1 - SCROLLBAR_COLS;
		const maxHeight = overlayMaxHeight(rows);
		const previewBudget = Math.max(0, maxHeight - CHROME_ROWS - 1);
		const preview = previewBudget > 0 ? this.selectionLines(textWidth, previewBudget) : [];
		// The pending suggested question is rendered as a block above the input; reserve its rows so it never squeezes the viewport.
		const suggestionRows = this.prefilled ? wrapTextWithAnsi(QUICK_QUESTION, Math.max(1, textWidth - 2)).length : 0;
		const fixedRows = CHROME_ROWS + preview.length + suggestionRows;
		const capacity = maxHeight - fixedRows;
		if (this.picker) this.resizePicker(capacity);
		else this.pickerCapacity = capacity;
		this.viewportRow = preview.length + 1;

		const content = this.picker ? this.picker.render(textWidth) : this.transcriptLines(textWidth);
		const viewport = fitHeight(fixedRows + content.length, maxHeight) - fixedRows;
		let visible: string[] = content;
		let overflow = false;
		let thumb: ReturnType<typeof scrollbarThumb> = undefined;
		if (this.picker) {
			// 列表自带翻页信息行，这里只负责装进视口
			visible = content.slice(0, viewport);
		} else {
			const settled = settleScroll(this.scrollTop, content.length, viewport, this.followingEnd);
			this.scrollTop = settled.scrollTop;
			this.followingEnd = settled.followingEnd;
			this.geometry = { contentHeight: content.length, viewportHeight: viewport, scrollTop: settled.scrollTop };
			overflow = content.length > viewport;
			thumb = scrollbarThumb(content.length, viewport, settled.scrollTop);
			if (overflow) visible = content.slice(settled.scrollTop, settled.scrollTop + viewport);
		}

		const body: string[] = preview.map((line) => this.frameLine(line, textWidth, false, false));
		for (let row = 0; row < viewport; row++) {
			const inThumb = thumb !== undefined && row >= thumb.start && row < thumb.start + thumb.length;
			body.push(this.frameLine(visible[row] ?? "", textWidth, overflow, inThumb));
		}
		if (this.prefilled) {
			// Shown as its own block so the whole sentence is visible; the input line alone would scroll it away.
			for (const line of wrapTextWithAnsi(QUICK_QUESTION, textWidth - 2)) body.push(this.frameLine(th.fg("muted", `? ${line}`), textWidth, false, false));
		}
		const [inputLine = ""] = this.input.render(Math.max(1, textWidth - INPUT_PROMPT_WIDTH));
		const prompt = this.picker ? th.fg("accent", "/ ") : th.fg("accent", "❯ ");
		let inputDisplay = inputLine;
		if (!this.input.getValue()) {
			// Pi pads Input.render() to full width. Drop the padding, but keep the cursor marker.
			inputDisplay = inputLine.trimEnd();
			const available = Math.max(0, textWidth - INPUT_PROMPT_WIDTH - visibleWidth(inputDisplay));
			inputDisplay += th.fg("dim", truncateToWidth(this.inputHint(), available));
		}
		body.push(this.frameLine(`${prompt}${inputDisplay}`, textWidth, false, false));

		const tier = thinkingLabel(this.thinking);
		const title = ` Ask about selection · ${formatModelRef(this.model)}${tier ? ` · ${tier}` : ""} `;
		// The title (model, tier) is essential; the hints are decoration and only appear when they fit
		// beside it, so a narrow box never truncates the model name.
		const hints = [this.deps.tui.mode === "fullscreen" ? " draggable " : "", this.hideHint() ?? ""];
		let right = "";
		for (const hint of hints) {
			if (hint && innerWidth - visibleWidth(title) - visibleWidth(right) >= visibleWidth(hint) + 4) right += hint;
		}
		return [
			th.fg("borderAccent", `╭${this.rule(title, innerWidth - visibleWidth(right))}${right}╮`),
			...body,
			th.fg("borderAccent", `╰${this.rule(this.hint(overflow), innerWidth)}╯`),
		];
	}

	/** 顶部 / 底部横线：label 后用 ─ 补满。中文占 2 列，必须按显示宽度算 */
	private rule(label: string, innerWidth: number): string {
		const text = truncateToWidth(label, innerWidth);
		return `${text}${"─".repeat(Math.max(0, innerWidth - visibleWidth(text)))}`;
	}

	private inputHint(): string {
		if (this.picker) return this.pickerKind === "insert" ? "type to filter" : "type to filter models";
		if (!this.hasSource()) return `paste text, or ${keyLabel(this.deps.imagePasteShortcut)} an image`;
		if (this.prefilled) return "Enter to send · type your own instead";
		if (this.history.length === 0 && this.phase === "idle") return "Enter to explain, or type a question";
		return "type a follow-up";
	}

	private hint(overflow: boolean): string {
		if (this.picker) return this.pickerKind === "insert"
			? ` ↑↓ choose · Enter insert · Esc cancel `
			: ` ↑↓ choose · Enter set · Esc cancel `;
		const scroll = overflow ? ` · ↑↓/PgUp/PgDn scroll ` : "";
		// Esc first: in a narrow box the end of this line is what gets cut.
		return ` Esc close · Enter ask · ${MODEL_PICKER_LABEL} model · ${keyLabel(this.deps.thinkingShortcut)} thinking · Ctrl+E insert · ${keyLabel(this.deps.minimizeShortcut)} hide${scroll}`;
	}

	/** One body row: │ text(pad) track │. The scrollbar is drawn on overflow; the thumb row uses the accent colour. */
	private frameLine(content: string, textWidth: number, overflow: boolean, inThumb: boolean): string {
		const th = this.deps.theme;
		const text = truncateToWidth(content, textWidth);
		const pad = " ".repeat(Math.max(0, textWidth - visibleWidth(text)));
		const bar = overflow ? ` ${inThumb ? th.fg("accent", "┃") : th.fg("dim", "│")}` : "  ";
		return `${th.fg("dim", "│")} ${text}${pad}${bar}${th.fg("dim", "│")}`;
	}

	private selectionLines(textWidth: number, rowBudget: number): string[] {
		const th = this.deps.theme;
		if (!this.selection) {
			if (this.imageAttachments() > 0) return [th.fg("accent", `[image attached]`), th.fg("dim", "sent: image + this chat only")];
			return [th.fg("warning", `Nothing selected: paste the text, or press ${keyLabel(this.deps.imagePasteShortcut)} for an image`)];
		}
		// Kept short on purpose: this line is what the user reads before pressing Enter, so it must survive a 40-column box.
		const scope = th.fg("dim", this.deps.hasBackground ? "sent: selection + chat background" : "sent: passage + this chat only");
		// Say so when the model can read files: it changes what this question may touch.
		const toolsLine = this.deps.toolsEnabled && rowBudget >= 3 ? [th.fg("dim", "file tools on: read · list_dir · grep")] : [];
		// The scope line survives at any size: it is what the user judges "press Enter?" by.
		if (rowBudget === 1) return [scope];
		const wrapped = this.selection.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, textWidth - 4)));
		const shown = wrapped.slice(0, Math.max(1, Math.min(SELECTION_PREVIEW_LINES, rowBudget - 1 - toolsLine.length)));
		const preview = shown.map((line, index) => {
			const prefix = index === 0 ? "「" : " ";
			if (index < shown.length - 1) return th.fg("muted", `${prefix}${line}`);
			const suffix = wrapped.length > shown.length ? "…」" : "」";
			const available = Math.max(0, textWidth - visibleWidth(prefix + suffix));
			return th.fg("muted", `${prefix}${truncateToWidth(line, available, "")}${suffix}`);
		});
		return [...preview, th.fg("dim", scope), ...toolsLine];
	}

	private elapsedSuffix(): string {
		if (this.startedAt === undefined) return "";
		const seconds = Math.floor((Date.now() - this.startedAt) / 1000);
		return seconds < 1 ? "" : ` ${seconds}s`;
	}

	/** 问答区全部内容行；裁剪由 layout 按视口做 */
	private transcriptLines(textWidth: number): string[] {
		const th = this.deps.theme;
		const lines: string[] = [];
		for (const exchange of this.history) {
			lines.push(...wrapTextWithAnsi(`You: ${displayQuestion(exchange.question, this.deps.cwd)}`, textWidth).map((line) => th.fg("accent", line)));
			lines.push(...(exchange.notes ?? []).map((note) => th.fg("dim", `  ⤷ ${note}`)));
			lines.push(...this.markdownLines(textOf(exchange.answer), textWidth - 2));
			if (exchange.answer.stopReason === "aborted") lines.push(th.fg("dim", "(cancelled)"));
			lines.push("");
		}
		if (this.phase === "streaming") {
			lines.push(...wrapTextWithAnsi(`You: ${displayQuestion(this.currentQuestion, this.deps.cwd)}`, textWidth).map((line) => th.fg("accent", line)));
			lines.push(...this.pendingNotes.map((note) => th.fg("dim", `  ⤷ ${note}`)));
			if (this.streaming) lines.push(...this.markdownLines(this.streaming, textWidth - 2));
			lines.push(th.fg("accent", `thinking${this.elapsedSuffix()} · Esc cancels ▌`));
		}
		if (this.errorText) lines.push(th.fg("error", this.errorText));
		return lines;
	}

	/** Alt+V: store the clipboard image as a file and insert its path, exactly like pi's own editor. */
	private async handlePasteImage(): Promise<void> {
		const path = await this.deps.pasteImage();
		if (!path) {
			this.errorText = "No image on the clipboard, or image paste is not available here";
		} else {
			this.errorText = "";
			// handleInput inserts at the cursor, which is what typing the path would do.
			this.input.handleInput(`${path} `);
		}
		this.refresh();
		this.deps.tui.requestRender();
	}

	/** How many image files the question in the box refers to. */
	private imageAttachments(): number {
		return extractImagePaths(this.input.getValue(), this.deps.cwd).images.length;
	}

	/** A source is a selected or pasted passage, or an image attached to the question. */
	private hasSource(): boolean {
		return Boolean(this.selection) || this.imageAttachments() > 0;
	}

	/** The "hide" label at the right end of the title bar, when there is room for it. */
	private hideHint(): string | undefined {
		if (this.lastWidth - 2 < 40) return undefined;
		return ` ${keyLabel(this.deps.minimizeShortcut)} hide `;
	}
}
