/**
 * 组装发给解释模型的上下文：选中片段 + 所属消息 + 最近几条对话。
 * 设计目标：
 * - 解释请求与主对话完全隔离，这里是唯一碰 session 数据的地方，且只读
 * - 首条 user message 在多轮追问间保持不变 → 后续轮次命中 prefix 缓存
 * 纯逻辑，不依赖 pi 运行时，可独立测试。
 */
import type { AssistantMessage, Message, TextContent, UserMessage } from "@earendil-works/pi-ai";

/** session 分支里的一条记录；只关心 type 和 message */
export interface BranchEntry {
	type: string;
	message?: unknown;
}

export interface Background {
	/** 选中片段所属消息的角色；没定位到为 undefined */
	ownerRole?: "user" | "assistant";
	/** 已格式化的对话背景（给模型看的纯文本块） */
	contextBlock: string;
}

/** 一轮已完成的问答；answer 直接保留模型返回的原消息对象 */
export interface Exchange {
	question: string;
	answer: AssistantMessage;
}

export interface BackgroundInput {
	selection: string;
	entries: readonly BranchEntry[];
	recentCount: number;
}

/** Used when the selection comes from the Pi transcript and background is attached. */
export const SYSTEM_PROMPT = `You are the "ask about selection" assistant inside the pi terminal. The user selected a passage from a conversation between an AI assistant and a user, and asks about it.
Rules:
1. Answer only what the user asks about the selected passage. Be concise and direct, and reply in the user's language.
2. <context> is the conversation surrounding the selection. Use it only to resolve references and intent; do not answer old questions from it.
3. The selection was copied from the rendered terminal screen, so it may contain wrapped lines, box-drawing characters, or lost Markdown markers. Do not be confused by that.
4. The user may ask follow-up questions; they usually still refer to the same selection.`;

/** Used for text the user pasted explicitly: there is no conversation context, so do not pretend there is. */
export const PASTED_SYSTEM_PROMPT = `You are the "ask about selection" assistant inside the pi terminal. The user pasted a passage and asks about it.
Rules:
1. Answer only what the user asks about the passage. Be concise and direct, and reply in the user's language.
2. The passage may come from anywhere and has no additional conversation context; do not assume any.
3. The user may ask follow-up questions; they usually still refer to the same passage.`;

/** 单条背景消息最多带这么多字符，避免长消息把解释请求撑大 */
const MAX_MESSAGE_CHARS = 4000;
/** 用选中片段的前 N 个归一化字符做定位 */
const NEEDLE_CHARS = 60;
/** 短于这个长度不尝试定位（避免一个词匹配到一堆消息） */
const MIN_NEEDLE_CHARS = 8;

/**
 * 把文本压成"匹配键"：去掉 Markdown 标记、框线和全部空白。
 * 屏幕复制件有折行空格、源文本有 `**` 变成的空格，两边都抹掉才能对上。
 */
export function normalizeForMatch(text: string): string {
	return text.replace(/[\u2500-\u257F]|[*_`#>|~]|\s+/g, "");
}

/** 取一条消息里的纯文本（跳过 thinking、tool call、图片） */
export function extractText(message: Message): string {
	const content = message.content as unknown;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** 定位选中片段所属消息，并组装背景块 */
export function buildBackground({ selection, entries, recentCount }: BackgroundInput): Background {
	const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message) continue;
		const message = entry.message as Message;
		if (message.role !== "user" && message.role !== "assistant") continue;
		const text = extractText(message).trim();
		if (text) turns.push({ role: message.role, text });
	}

	const needle = normalizeForMatch(selection).slice(0, NEEDLE_CHARS);
	let ownerIndex = -1;
	if (needle.length >= MIN_NEEDLE_CHARS) {
		for (let i = turns.length - 1; i >= 0; i--) {
			if (normalizeForMatch(turns[i].text).includes(needle)) {
				ownerIndex = i;
				break;
			}
		}
	}

	const picked = new Set<number>();
	for (let i = Math.max(0, turns.length - recentCount); i < turns.length; i++) picked.add(i);
	if (ownerIndex >= 0) picked.add(ownerIndex);

	const lines = [...picked]
		.sort((a, b) => a - b)
		.map((i) => {
			const turn = turns[i];
			const tag = i === ownerIndex ? `${turn.role} · the selected passage is from this message` : turn.role;
			const body = turn.text.length > MAX_MESSAGE_CHARS ? `${turn.text.slice(0, MAX_MESSAGE_CHARS)}… (truncated)` : turn.text;
			return `[${tag}]\n${body}`;
		});

	return {
		ownerRole: ownerIndex >= 0 ? turns[ownerIndex].role : undefined,
		contextBlock: lines.join("\n\n"),
	};
}

/** 首条 user message：选中片段 + 背景 + 第一个问题。多轮间保持不变 */
export function wrapFirstQuestion(selection: string, background: Background | undefined, question: string): string {
	const parts = [`<selection>\n${selection.trim()}\n</selection>`];
	const block = background?.contextBlock;
	if (block) parts.push(`<context>\n${block}\n</context>`);
	parts.push(`<question>\n${question}\n</question>`);
	return parts.join("\n\n");
}

export function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

export function textOf(message: AssistantMessage): string {
	return message.content
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/**
 * 拼出一次解释请求的 messages：
 * U1 A1 U2 A2 … Uk Ak U(当前)。U1 携带选中片段与背景，之后不再变化。
 */
export function assembleMessages(
	selection: string,
	background: Background | undefined,
	history: readonly Exchange[],
	question: string,
): Message[] {
	const messages: Message[] = [userMessage(wrapFirstQuestion(selection, background, history[0]?.question ?? question))];
	for (let i = 0; i < history.length; i++) {
		messages.push(history[i].answer);
		if (i < history.length - 1) messages.push(userMessage(history[i + 1].question));
	}
	if (history.length > 0) messages.push(userMessage(question));
	return messages;
}
