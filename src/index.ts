/**
 * ask-selection 入口：注册快捷键与 /ask 命令，把各模块粘起来。
 * 触发层只做三件事：读选区 → 开浮层 → 关浮层时按需插入编辑器；外加模型解析与配置写回。
 */
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { reasoningFor, type ThinkingChoice } from "./thinking_level.ts";
import { AskOverlay } from "./ask_overlay.ts";
import { assembleMessages, buildBackground, PASTED_SYSTEM_PROMPT, SYSTEM_PROMPT, textOf, type Exchange } from "./context_builder.ts";
import {
	formatModelRef,
	loadConfig,
	parseModelSpec,
	saveConfig,
	type AskSelectionConfig,
	type ModelRef,
} from "./config.ts";
import { overlayWidth } from "./overlay_geometry.ts";
import type { KeyId } from "@earendil-works/pi-tui";
import { readSelection } from "./selection.ts";

type StreamOptions = Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[2];

export default function (pi: ExtensionAPI) {
	const configPath = join(getAgentDir(), "ask-selection.json");
	const config = loadConfig(configPath);
	const open = (ctx: ExtensionContext) => openOverlay(ctx, config, configPath);

	pi.registerShortcut(config.shortcut as Parameters<ExtensionAPI["registerShortcut"]>[0], {
		description: "Ask about a selection in a separate overlay (nothing is added to the main session)",
		handler: open,
	});
	pi.registerCommand("ask", {
		description: "Ask about a selection in a separate overlay (paste text if nothing is selected)",
		handler: async (_args, ctx) => {
			await open(ctx);
		},
	});
}

async function openOverlay(ctx: ExtensionContext, config: AskSelectionConfig, configPath: string): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("ask-selection is only available in interactive mode", "error");
		return;
	}
	const initial = resolveModel(ctx, config.model);
	if (!initial) return;
	// 用户在浮层里切模型后，后续请求立刻用新模型，不用等 /reload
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
			// 选区要在浮层弹出前同步读取：这是 pi 内部状态，晚一步可能被重绘清掉
			const selection = readSelection(tui) ?? "";
			// Pasted text may come from elsewhere: do not attach main-session background to it.
			const background = selection ? buildBackground({
				selection,
				entries: ctx.sessionManager.getBranch(),
				recentCount: config.contextMessages,
			}) : undefined;
			const history: Exchange[] = [];
			return new AskOverlay({
				tui,
				theme,
				selection,
				hasBackground: Boolean(background?.contextBlock),
				onMove: (row, col) => { position = { row, col }; },
				model: live.model,
				models,
				// The model record knows which thinking levels it supports; the overlay derives its picker from it.
				lookupModel: (ref) => ctx.modelRegistry.find(ref.provider, ref.id),
				thinking: config.thinkingLevel,
				// Honour a user remap of pi's own "cycle thinking level" key; fall back to pi's default.
				thinkingCycleKeys: keybindings.getKeys("app.thinking.cycle" as never),
				thinkingShortcut: config.thinkingShortcut as KeyId,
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
					// 列表来自会话范围，这里一定能找到；找不到就保持原模型，不写配置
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
				ask: (source, question, signal, onText) =>
					askModel(ctx, live.model, source, background, history, question, signal, onText, config.thinkingLevel),
				onInsert: (text) => done(text),
				onClose: () => done(null),
			});
		},
		{
			overlay: true,
			overlayOptions,
			blocked: { kind: "question", message: "Ask about selection" },
		},
	);

	if (inserted) ctx.ui.pasteToEditor(inserted);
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

/**
 * 发一次解释请求。走 modelRegistry 直连 provider，不经过 agent session：
 * 不写 session 文件、不进 active branch，主对话的 prompt 缓存不受影响。
 */
async function askModel(
	ctx: ExtensionContext,
	model: Model<Api>,
	selection: string,
	background: ReturnType<typeof buildBackground> | undefined,
	history: Exchange[],
	question: string,
	signal: AbortSignal,
	onText: (text: string) => void,
	thinkingLevel: ThinkingChoice | undefined,
): Promise<AssistantMessage> {
	const messages = assembleMessages(selection, background, history, question);
	// Clamp to what this model supports: a saved tier survives a model switch instead of failing.
	const options: StreamOptions = { signal, ...(reasoningFor(model, thinkingLevel) ? { reasoning: reasoningFor(model, thinkingLevel) } : {}) };
	// 没有对话背景 = 用户显式粘贴的文本：系统提示词不能声称“从对话里选中”
	const systemPrompt = background?.contextBlock ? SYSTEM_PROMPT : PASTED_SYSTEM_PROMPT;
	// streamSimple：provider 中立的思考等级参数，不用关心各家 API 字段名
	const stream = ctx.modelRegistry.streamSimple(model, { systemPrompt, messages }, options);

	for await (const event of stream) {
		if (event.type === "text_delta") {
			onText(textOf(event.partial));
		} else if (event.type === "done") {
			history.push({ question, answer: event.message });
			return event.message;
		} else if (event.type === "error") {
			// 取消：保留已收到的部分，后续追问仍能看到
			if (event.reason === "aborted") {
				history.push({ question, answer: event.error });
				return event.error;
			}
			throw new Error(event.error.errorMessage ?? event.reason);
		}
	}
	throw new Error("The model returned no result");
}
