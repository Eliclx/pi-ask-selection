/**
 * ask-selection entry point: registers the shortcut and the /ask command and glues the modules
 * together. The trigger layer does three things: read the selection and the subjects → open the overlay → on close,
 * insert into the editor if asked. It also resolves the model, runs the request loop (tools, images)
 * and writes settings back.
 */
import { join } from "node:path";
import type { Api, AssistantMessage, ImageContent, Model, Tool, ToolCall } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId, OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { reasoningFor, type ThinkingChoice } from "./thinking_level.ts";
import { AskOverlay } from "./ask_overlay.ts";
import { normalizeImage, pasteClipboardImage } from "./clipboard_image.ts";
import { assembleMessages, buildBackground, scanTranscript, systemPromptFor, textOf, type Background, type Exchange, type Subject } from "./context_builder.ts";
import { HiddenIndicator, answerPreview, type HiddenIndicatorState } from "./hidden_indicator.ts";
import { showHintOnce } from "./first_run_hint.ts";
import { estimateTokens } from "./token_estimate.ts";
import { subjectOptions } from "./subject.ts";
import { keyLabel } from "./key_label.ts";
import {
	formatModelRef,
	loadConfig,
	parseModelSpec,
	saveConfig,
	type AskSelectionConfig,
	type ModelRef,
} from "./config.ts";
import { overlayWidth } from "./overlay_geometry.ts";
import { extractImagePaths } from "./question_images.ts";
import { readSelection } from "./selection.ts";
import { MAX_TOOL_CALLS, runSideTool, SIDE_TOOLS, toolResultMessage } from "./side_tools.ts";

type StreamOptions = Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[2];

/** The widget above the editor that says the overlay is hidden, not closed. */
const HIDDEN_WIDGET_KEY = "ask-selection-hidden";

/** What one opener call needs to know about an overlay that is already open. */
interface OverlayState {
	handle: OverlayHandle | undefined;
	/** Hidden by the user; the opener brings it back instead of opening a second one. */
	minimized: boolean;
	/** The hidden chat, for the reminder line: is a request running, how many answers, what is new. */
	busy: boolean;
	turns: number;
	/** An answer arrived since the overlay was hidden. */
	fresh: boolean;
	/** That answer was an error. */
	failed: boolean;
	/** First line of the newest answer, for the reminder line. */
	preview: string | undefined;
	activity: string | undefined;
}

export default function (pi: ExtensionAPI) {
	const configPath = join(getAgentDir(), "ask-selection.json");
	const config = loadConfig(configPath);
	// One overlay per session: a hidden one is restored rather than duplicated.
	const state: OverlayState = { handle: undefined, minimized: false, busy: false, turns: 0, fresh: false, failed: false, preview: undefined, activity: undefined };
	const open = (ctx: ExtensionContext) => openOverlay(ctx, config, configPath, state);
	
	pi.registerShortcut(config.shortcut as Parameters<ExtensionAPI["registerShortcut"]>[0], {
		description: "Ask about a selection in a separate overlay (nothing is added to the main session)",
		handler: open,
	});
	pi.registerCommand("ask", {
		description: "Ask about a selection, the last answer, or a pasted text/image in a separate overlay",
		handler: async (_args, ctx) => {
			await open(ctx);
		},
	});
	// The key that hides the overlay inside it brings it back from the main editor: pi hands a focused
	// overlay its keys first, so the two handlers never both see one press.
	// A shortcut is not in any command list; say what it does once, on the first session after installation.
	pi.on("session_start", (_event, ctx) => {
		// Only where the shortcut exists: the hint is pointless in print or RPC mode.
		if (config.startupHint && ctx.mode === "tui") showHintOnce(getAgentDir(), (message) => ctx.ui.notify(message, "info"), keyLabel(config.shortcut));
	});

	pi.registerShortcut(config.minimizeShortcut as KeyId, {
		description: "Bring back the hidden ask overlay (the same key hides it inside the overlay)",
		handler: (ctx) => {
			if (state.minimized && state.handle) {
				restoreOverlay(state, ctx.ui);
				return;
			}
			ctx.ui.notify(`ask-selection: nothing is hidden — ${keyLabel(config.shortcut)} opens it`, "info");
		},
	});

}

async function openOverlay(ctx: ExtensionContext, config: AskSelectionConfig, configPath: string, state: OverlayState): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("ask-selection is only available in interactive mode", "error");
		return;
	}
	// A hidden overlay keeps its chat; bring it back rather than asking the user to start over.
	if (state.minimized && state.handle) {
		restoreOverlay(state, ctx.ui);
		return;
	}
	const initial = resolveModel(ctx, config.model);
	if (!initial) return;
	// A new chat: counts from the previous one must not leak into the reminder line.
	Object.assign(state, { busy: false, turns: 0, fresh: false, failed: false, preview: undefined, activity: undefined });
	// A model switch inside the overlay applies to the very next request, without /reload.
	const live = { model: initial };
	// Mirror the built-in picker: when the session is narrowed with --models/enabledModels, only list those.
	const scoped = ctx.scopedModels.length > 0 ? ctx.scopedModels.map((entry) => entry.model) : ctx.modelRegistry.getAvailable();
	const models = toModelRefs(scoped);
	// If the initial model is outside the list (e.g. pinned in config) still allow it, but do not list it.
	if (!models.some((ref) => formatModelRef(ref) === formatModelRef(live.model))) models.unshift(live.model);

	let liveTui: TUI | undefined;
	let position: { row: number; col: number } | undefined;
	// Pi 1.10 keeps this object by reference and reads its getters on every repaint (dragging and width
	// tracking depend on that). It MUST be passed as an object: a probe against Pi 1.10.0 showed that the
	// extension layer calls an overlayOptions factory once but ignores width/row/col from its return
// value (the overlay rendered full-width at column 0 and dragging stopped working).
	const overlayOptions = {
		anchor: "center" as const,
		get width() { return overlayWidth(liveTui?.terminal.columns ?? 80); },
		get row() { return position?.row; },
		get col() { return position?.col; },
	};

	const inserted = await ctx.ui.custom<string | null>(
		(tui, theme, keybindings, done) => {
			liveTui = tui;
			// Read the selection before the overlay pops up: it is pi-internal state that a repaint may clear.
			const selection = readSelection(tui) ?? "";
			// What Tab can cycle to: the selection, its whole message, the last answer, the last tool result.
			const entries = ctx.sessionManager.getBranch();
			const subjects = subjectOptions(scanTranscript(entries), selection);
			// The background is fixed by the first question's subject and built on first use; the preview
			// line only needs its size, estimated from the default subject.
			const backgroundFor = (subject: Subject | null): Background | undefined => subject && subject.kind !== "pasted"
				? buildBackground({ selection: subject.text, entries, recentCount: config.contextMessages, excludeAt: subject.at })
				: undefined;
			let background: Background | undefined | "unset" = "unset";
			const backgroundTokens = subjects[0] ? estimateTokens(backgroundFor(subjects[0])?.contextBlock ?? "") : 0;
			const history: Exchange[] = [];
			return new AskOverlay({
				tui,
				theme,
				subjects,
				backgroundTokens,
				onMove: (row, col) => { position = { row, col }; },
				model: live.model,
				models,
				// The model record knows which thinking levels it supports; the overlay derives its picker from it.
				lookupModel: (ref) => ctx.modelRegistry.find(ref.provider, ref.id),
				thinking: config.thinkingLevel,
				// Honour a user remap of pi's own "cycle thinking level" key; fall back to pi's default.
				thinkingCycleKeys: keybindings.getKeys("app.thinking.cycle" as never),
				thinkingShortcut: config.thinkingShortcut as KeyId,
				toolsEnabled: config.tools,
				// pi's own paste-image binding (alt+v / ctrl+v depending on platform) plus the configured key.
				imagePasteShortcut: config.imagePasteShortcut as KeyId,
				imagePasteKeys: [config.imagePasteShortcut as KeyId, ...keybindings.getKeys("app.clipboard.pasteImage" as never)],
				pasteImage: pasteClipboardImage,
				cwd: ctx.cwd,
				minimizeShortcut: config.minimizeShortcut as KeyId,
				onMinimize: () => hideOverlay(state, ctx.ui, config),
				onThinkingChange: (choice) => {
					config.thinkingLevel = choice;
					const saved = saveConfig({ thinkingLevel: choice }, configPath);
					ctx.ui.notify(
						saved.ok
							? `ask-selection: thinking level → ${choice} (saved to ask-selection.json)`
							: `ask-selection: thinking level → ${choice}, but saving the setting failed: ${saved.error}`,
						saved.ok ? "info" : "warning",
					);
					return true;
				},
				onModelChange: (ref) => {
					// The list comes from the session scope, so the record exists; if not, keep the current model and do not save.
					const found = ctx.modelRegistry.find(ref.provider, ref.id);
					if (!found) {
						ctx.ui.notify("That model is no longer available; keeping the current one", "warning");
						return false;
					}
					live.model = found;
					config.model = formatModelRef(ref);
					const saved = saveConfig({ model: config.model }, configPath);
					ctx.ui.notify(
						saved.ok
							? `ask-selection: explanation model → ${config.model} (saved to ask-selection.json)`
							: `ask-selection: switched to ${config.model}, but saving the setting failed: ${saved.error}`,
						saved.ok ? "info" : "warning",
					);
					return true;
				},
				ask: async (subject, question, signal, onText, onActivity) => {
					state.busy = true;
					state.activity = undefined;
					refreshIndicator(state, ctx.ui, config);
					try {
						// The first question fixes what the chat is about: the background is built for its subject once.
						if (background === "unset") background = backgroundFor(history[0]?.subject ?? subject);
						const { answer, images } = await askModel(ctx, live.model, subject, background, history, question, signal, onText, (line) => {
							state.activity = line;
							onActivity(line);
							refreshIndicator(state, ctx.ui, config);
						}, config.thinkingLevel, config.tools);
					state.failed = answer.stopReason === "error";
					state.preview = state.failed ? undefined : answerPreview(textOf(answer));
					return { answer, images };
					} finally {
						state.busy = false;
						state.activity = undefined;
						state.turns = history.length;
						if (state.minimized) state.fresh = true;
						refreshIndicator(state, ctx.ui, config);
					}
				},
				onInsert: (text) => done(text),
				onClose: () => done(null),
			});
		},
		{
			overlay: true,
			overlayOptions,
			blocked: { kind: "question", message: "Ask about selection" },
			// The handle is what hiding and restoring the overlay need.
			onHandle: (handle) => { state.handle = handle; },
		},
	);
	// Closed for good: whatever the reminder said, there is nothing hidden any more.
	hideIndicator(ctx.ui);
	state.handle = undefined;
	state.minimized = false;

	if (inserted) ctx.ui.pasteToEditor(inserted);
}

/** Hide the overlay and leave the reminder line in its place. */
function hideOverlay(state: OverlayState, ui: ExtensionContext["ui"], config: AskSelectionConfig): void {
	if (!state.handle) return;
	state.handle.setHidden(true);
	state.handle.unfocus();
	state.minimized = true;
	state.fresh = false;
	showIndicator(state, ui, config);
}

/** Show the overlay again where it was and take the reminder line away. */
function restoreOverlay(state: OverlayState, ui: ExtensionContext["ui"]): void {
	if (!state.handle) return;
	state.handle.setHidden(false);
	state.handle.focus();
	state.minimized = false;
	state.fresh = false;
	hideIndicator(ui);
}

/** (Re)draw the reminder line from the current state; replacing the widget is how it updates. */
function showIndicator(state: OverlayState, ui: ExtensionContext["ui"], config: AskSelectionConfig): void {
	const read = (): HiddenIndicatorState => ({
		busy: state.busy,
		turns: state.turns,
		fresh: state.fresh,
		failed: state.failed,
		preview: state.fresh ? state.preview : undefined,
		activity: state.activity,
		restoreKey: keyLabel(config.minimizeShortcut),
	});
	ui.setWidget(HIDDEN_WIDGET_KEY, (_tui, theme) => new HiddenIndicator(read, (part, text) => theme.fg(part, text), () => restoreOverlay(state, ui)), {
		placement: "aboveEditor",
	});
}

/** Only while hidden: the line exists for exactly as long as the overlay is out of sight. */
function refreshIndicator(state: OverlayState, ui: ExtensionContext["ui"], config: AskSelectionConfig): void {
	if (state.minimized) showIndicator(state, ui, config);
}

function hideIndicator(ui: ExtensionContext["ui"]): void {
	ui.setWidget(HIDDEN_WIDGET_KEY, undefined);
}

function toModelRefs(models: readonly Model<Api>[]): ModelRef[] {
	const seen = new Set<string>();
	return models.flatMap((model) => {
		const ref = { provider: model.provider, id: model.id };
		const key = formatModelRef(ref);
		if (seen.has(key)) return [];
		seen.add(key);
		return [ref];
	});
}

/** "provider/model-id" → Model; falls back to the current session model when not found. */
function resolveModel(ctx: ExtensionContext, spec: string): Model<Api> | undefined {
	if (spec === "current") {
		if (!ctx.model) ctx.ui.notify("Select a main session model with /model first", "warning");
		return ctx.model;
	}
	const ref = parseModelSpec(spec);
	const found = ref ? ctx.modelRegistry.find(ref.provider, ref.id) : undefined;
	if (found) return found;
	const fallback = ctx.model;
	ctx.ui.notify(fallback ? `ask-selection: model ${spec} not found; using the current session model` : `ask-selection: model ${spec} not found, and there is no current session model`, "warning");
	return fallback ?? undefined;
}

/** Load the image files a question refers to and normalise them the way pi does before sending. */
async function loadImages(paths: readonly string[], signal: AbortSignal): Promise<ImageContent[]> {
	const images: ImageContent[] = [];
	for (const path of paths) {
		if (signal.aborted) break;
		try {
				const raw = await readFile(path);
			const mime: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
			const mimeType = mime[extname(path).toLowerCase()] ?? "image/png";
			const normalized = await normalizeImage(new Uint8Array(raw), mimeType);
			images.push({ type: "image", data: normalized.data, mimeType: normalized.mimeType });
		} catch {
			// A path that cannot be read is skipped; the text still goes out.
		}
	}
	return images;
}

/**
 * Run one question to completion.
 *
 * It goes straight to the provider through the model registry, not through the agent session:
 * nothing is written to the session file or the active branch, so the main conversation's prompt
 * cache is untouched. When tools are enabled the model may call them; each round appends the
 * assistant message and the tool results, and the first user message never changes, so the
 * prefix cache keeps hitting across rounds and follow-ups.
 */
async function askModel(
	ctx: ExtensionContext,
	model: Model<Api>,
	subject: Subject | null,
	background: Background | undefined,
	history: Exchange[],
	question: string,
	signal: AbortSignal,
	onText: (text: string) => void,
	onActivity: (line: string) => void,
	thinkingLevel: ThinkingChoice | undefined,
	toolsEnabled: boolean,
	): Promise<{ answer: AssistantMessage; images: ImageContent[] }> {
	// pi-ai wants a mutable array; the definitions themselves are shared and never changed.
	const tools: Tool[] | undefined = toolsEnabled ? [...SIDE_TOOLS] : undefined;
	// Image paths in the question (inserted by the paste-image key, or typed) become image blocks.
	const { text: questionText, images: imagePaths } = extractImagePaths(question, ctx.cwd);
	const images = imagePaths.length ? await loadImages(imagePaths, signal) : [];
	const hasImage = images.length > 0;
	// Framed by the first question's subject, never the current one: the system prompt and the first message stay identical.
	const first = history.length > 0 ? history[0].subject ?? subject : subject;
	const systemPrompt = systemPromptFor({ subject: first ?? undefined, hasBackground: Boolean(background?.contextBlock), tools: Boolean(tools), image: hasImage });
	const messages = assembleMessages(subject, background, history, questionText, images);
	// Clamp to what this model supports: a saved tier survives a model switch instead of failing.
	const tier = reasoningFor(model, thinkingLevel);
	const options: StreamOptions = { signal, ...(tier ? { reasoning: tier } : {}) };

	// Text already shown from earlier rounds stays on screen; the next round continues below it.
	let shown = "";
	let calls = 0;
	for (let round = 0; ; round++) {
		const stream = ctx.modelRegistry.streamSimple(model, { systemPrompt, messages, ...(tools ? { tools } : {}) }, options);
		let final: AssistantMessage | undefined;
		for await (const event of stream) {
			if (event.type === "text_delta") {
				onText(shown + textOf(event.partial));
			} else if (event.type === "done") {
				final = event.message;
			} else if (event.type === "error") {
					// Remembered with its subject and images: every later request is rebuilt from this list.
					history.push({ question, answer: event.error, subject, images });
					return { answer: event.error, images };
			}
		}
		if (!final) throw new Error("The model returned no message");
		const toolCalls = final.content.filter((part): part is ToolCall => part.type === "toolCall");
		if (!tools || toolCalls.length === 0) {
				history.push({ question, answer: final, subject, images });
				return { answer: final, images };
		}
		// A cancelled request stops here: the partial message is what the user keeps.
			if (signal.aborted) return { answer: { ...final, stopReason: "aborted" }, images };
		// Past the budget every call is answered with "exhausted"; a model that still keeps calling is cut off
		// rather than looped forever. The last round has already been given that chance.
		if (round >= MAX_TOOL_CALLS + 1) throw new Error(`The model kept calling tools after ${calls} call(s); stopped`);
		messages.push(final);
		const said = textOf(final).trim();
		if (said) shown += `${said}\n\n`;
		for (const call of toolCalls) {
			if (signal.aborted) break;
			if (calls >= MAX_TOOL_CALLS) {
				messages.push(toolResultMessage(call, { content: [{ type: "text", text: "Tool call budget exhausted for this question; answer with what you already have." }], isError: true, touched: [], summary: "" }));
				continue;
			}
			calls++;
			const args = call.arguments as Record<string, unknown>;
			onActivity(`${call.name} ${typeof args?.path === "string" ? args.path : typeof args?.pattern === "string" ? `"${args.pattern}"` : ""}`.trim());
			const result = await runSideTool(call.name, args, { cwd: ctx.cwd, signal, processImage: normalizeImage });
			if (result.summary) onActivity(result.summary);
			messages.push(toolResultMessage(call, result));
		}
	}
}
