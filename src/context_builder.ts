/**
 * Assembles the context sent to the explanation model: selected passage + the message it belongs
 * to + the most recent turns, followed by the overlay's own Q&A turns.
 * Design goals:
 * - The explanation request is fully isolated from the main conversation; this is the only module
 *   that touches session data, and it only reads.
 * - The first user message stays byte-identical across follow-ups, so later turns hit the prefix
 *   cache.
 * Pure logic with no pi runtime dependency, so it is unit-tested on its own.
 */
import type { AssistantMessage, ImageContent, Message, TextContent, UserMessage } from "@earendil-works/pi-ai";

/** One record of the session branch; only `type` and `message` matter here. */
export interface BranchEntry {
	type: string;
	message?: unknown;
}

export interface Background {
	/** Role of the message the selection belongs to; undefined when it could not be located. */
	ownerRole?: "user" | "assistant";
	/** The formatted conversation background (a plain-text block for the model). */
	contextBlock: string;
}

/** One completed Q&A turn. `answer` keeps the model's raw message object. */
export interface Exchange {
	question: string;
	answer: AssistantMessage;
	/** What the side chat's tools read while answering, shown in the transcript as muted lines. */
	notes?: string[];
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

/** Appended when the side chat may call its read-only file tools. */
export const TOOLS_RULES = `You can call three read-only tools when that helps answer: read (a text file or an image file), list_dir, and grep. Relative paths resolve to the current working directory. You cannot run commands, change files, or read anything these tools refuse; never try to work around a refusal. Name the files you looked at in your answer.`;

/** Appended when the question carries images. */
export const IMAGE_RULES = `The user may attach images (for example a screenshot). They arrive as image content in the user's message; refer to them as "the image".`;

export interface SystemPromptInput {
	hasBackground: boolean;
	tools: boolean;
	image: boolean;
}

/** The system prompt for one request. It stays the same for the whole overlay session so the prefix cache keeps working. */
export function systemPromptFor({ hasBackground, tools, image }: SystemPromptInput): string {
	const rules = [hasBackground ? SYSTEM_PROMPT : PASTED_SYSTEM_PROMPT];
	if (tools) rules.push(TOOLS_RULES);
	if (image) rules.push(IMAGE_RULES);
	return rules.join("\n");
}

/** A background message carries at most this many characters, so a long one cannot swamp the request. */
const MAX_MESSAGE_CHARS = 4000;
/** The first N normalised characters of the selection are used to locate its message. */
const NEEDLE_CHARS = 60;
/** Shorter selections are not located (a few characters would match many messages). */
const MIN_NEEDLE_CHARS = 8;

/**
 * Reduce text to a matching key: drop Markdown markers, box-drawing characters and all whitespace.
 * The screen copy has wrapped-line spaces and the source has spaces where `**` was; both must go
 * for the two to line up.
 */
export function normalizeForMatch(text: string): string {
	return text.replace(/[\u2500-\u257F]|[*_`#>|~]|\s+/g, "");
}

/** The plain text of a message (skipping thinking, tool calls and images). */
export function extractText(message: Message): string {
	const content = message.content as unknown;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** Locate the message the selection belongs to and assemble the background block. */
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

/** The first user message: selection + background + first question. Unchanged across follow-ups. */
export function wrapFirstQuestion(selection: string, background: Background | undefined, question: string, imageCount = 0): string {
	const parts: string[] = [];
	if (selection) parts.push(`<selection>\n${selection.trim()}\n</selection>`);
	else if (imageCount > 0) parts.push(`[No text selection: the user attached ${imageCount} image${imageCount === 1 ? "" : "s"} to ask about.]`);
	const block = background?.contextBlock;
	if (block) parts.push(`<context>\n${block}\n</context>`);
	parts.push(`<question>\n${question || "(see the attached image)"}\n</question>`);
	return parts.join("\n\n");
}

export function userMessage(text: string, images: readonly ImageContent[] = []): UserMessage {
	return {
		role: "user",
		content: [{ type: "text", text }, ...images],
		timestamp: Date.now(),
	};
}

export function textOf(message: AssistantMessage): string {
	return message.content
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/**
 * Build the messages of one explanation request:
 * U1 A1 U2 A2 … Uk Ak U(current). U1 carries the selection and background and never changes.
 * `images` (when any) ride along with the current question.
 */
export function assembleMessages(
	selection: string,
	background: Background | undefined,
	history: readonly Exchange[],
	question: string,
	images: readonly ImageContent[] = [],
): Message[] {
	const firstQuestion = history[0]?.question ?? question;
	const firstImages = history.length === 0 ? images : [];
	const messages: Message[] = [userMessage(wrapFirstQuestion(selection, background, firstQuestion, firstImages.length), firstImages)];
	for (let i = 0; i < history.length; i++) {
		messages.push(history[i].answer);
		if (i < history.length - 1) messages.push(userMessage(history[i + 1].question));
	}
	if (history.length > 0) messages.push(userMessage(question, images));
	return messages;
}
