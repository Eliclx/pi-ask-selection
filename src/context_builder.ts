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
import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";

/** One record of the session branch; only `type` and `message` matter here. */
export interface BranchEntry {
	type: string;
	message?: unknown;
}

export interface Background {
	/** Role of the message the selection belongs to; undefined when it could not be located. */
	ownerRole?: "user" | "assistant";
	/** Branch position of that message. */
	ownerAt?: number;
	/** The formatted conversation background (a plain-text block for the model). */
	contextBlock: string;
}

/** One completed Q&A turn. `answer` keeps the model's raw message object. */
export interface Exchange {
	question: string;
	answer: AssistantMessage;
	/** What this question was about. `null` marks a question with no passage (an image only); unset means "the current subject". */
	subject?: Subject | null;
	/** The images sent with this question, so that later requests still carry them. */
	images?: readonly ImageContent[];
	/** What the side chat's tools read while answering, shown in the transcript as muted lines. */
	notes?: string[];
}

export interface BackgroundInput {
	selection: string;
	entries: readonly BranchEntry[];
	recentCount: number;
	/** Branch position of the message the subject is: it is sent as the passage, so the background skips it. */
	excludeAt?: number;
}

/** What the question is about. Every kind is sent as the passage; the kinds differ in how the model is told about it. */
export type SubjectKind = "selection" | "message" | "last-answer" | "last-tool" | "pasted";

export interface Subject {
	kind: SubjectKind;
	/** The passage itself. */
	text: string;
	/** Branch position of the message this subject is, when it is one. */
	at?: number;
	/** The tool whose output this is, for "last-tool". */
	toolName?: string;
}

export const SUBJECT_LABELS: Record<SubjectKind, string> = {
	"selection": "selection",
	"message": "whole message",
	"last-answer": "last answer",
	"last-tool": "last tool result",
	"pasted": "pasted text",
};

/** A string is a selection, as before subjects had kinds. */
export function toSubject(value: string | Subject | undefined | null): Subject {
	if (typeof value === "string") return { kind: "selection", text: value };
	if (!value) return { kind: "pasted", text: "" };
	return value;
}

/** One usable message of the session branch, in order. */
export interface TranscriptTurn {
	/** Position in the branch. */
	at: number;
	role: "user" | "assistant" | "toolResult";
	/** The plain text; thinking, tool calls and images are skipped. Empty messages are left out. */
	text: string;
	/** For a tool result. */
	toolName?: string;
	isError?: boolean;
}

/** Read the branch once, for the background and for the subjects Tab offers. Only `type` and `message` are read. */
export function scanTranscript(entries: readonly BranchEntry[]): TranscriptTurn[] {
	const turns: TranscriptTurn[] = [];
	entries.forEach((entry, at) => {
		if (entry.type !== "message" || !entry.message) return;
		const message = entry.message as Message;
		const text = extractText(message).trim();
		if (!text) return;
		if (message.role === "toolResult") {
			const result = message as ToolResultMessage;
			turns.push({ at, role: "toolResult", text, toolName: result.toolName, isError: Boolean(result.isError) });
		} else if (message.role === "user" || message.role === "assistant") {
			turns.push({ at, role: message.role, text });
		}
	});
	return turns;
}

const SUBJECT_CLAUSES: Record<SubjectKind, string> = {
	"selection": "The user selected a passage from a conversation between an AI assistant and a user, and asks about it.",
	"message": "The user asks about one whole message from a conversation between an AI assistant and a user; the passage is that message.",
	"last-answer": "The user asks about the assistant's most recent answer in a conversation between an AI assistant and a user; the passage is that answer.",
	"last-tool": "The user asks about the output of the assistant's most recent tool call in a conversation between an AI assistant and a user; the passage is that output.",
	"pasted": "The user pasted a passage and asks about it.",
};

/** Only a screen copy can carry wrapped lines and box-drawing characters; the other kinds are source text. */
const SCREEN_COPIED: ReadonlySet<SubjectKind> = new Set(["selection", "message"]);

const FOLLOW_UP_RULE = "The user may ask follow-up questions; they usually still refer to the same passage.";

/** The system prompt for one subject kind. A passage without conversation context gets the pasted wording. */
export function conversationPromptFor(kind: SubjectKind): string {
	const rules = [
		"1. Answer only what the user asks about the passage. Be concise and direct, and reply in the user's language.",
		"2. <context> is the conversation surrounding the passage. Use it only to resolve references and intent; do not answer old questions from it.",
	];
	if (SCREEN_COPIED.has(kind)) rules.push("3. The passage was copied from the rendered terminal screen, so it may contain wrapped lines, box-drawing characters, or lost Markdown markers. Do not be confused by that.");
	rules.push(`${rules.length + 1}. ${FOLLOW_UP_RULE}`);
	return `You are the "ask about selection" assistant inside the pi terminal. ${SUBJECT_CLAUSES[kind]}\nRules:\n${rules.join("\n")}`;
}

/** A passage that is not from the conversation: there is no context, so do not pretend there is. */
export const PASTED_SYSTEM_PROMPT = `You are the "ask about selection" assistant inside the pi terminal. ${SUBJECT_CLAUSES["pasted"]}
Rules:
1. Answer only what the user asks about the passage. Be concise and direct, and reply in the user's language.
2. The passage may come from anywhere and has no additional conversation context; do not assume any.
3. ${FOLLOW_UP_RULE}`;

/** Kept for a selection that could not be attached to its conversation. */
export const SYSTEM_PROMPT = conversationPromptFor("selection");

/** Appended when the side chat may call its read-only file tools. */
export const TOOLS_RULES = `You can call three read-only tools when that helps answer: read (a text file or an image file), list_dir, and grep. Relative paths resolve to the current working directory. You cannot run commands, change files, or read anything these tools refuse; never try to work around a refusal. Name the files you looked at in your answer.`;

/** Appended when the question carries images. */
export const IMAGE_RULES = `The user may attach images (for example a screenshot). They arrive as image content in the user's message; refer to them as "the image".`;

export interface SystemPromptInput {
	/** What the first question of this chat was about; the whole chat keeps that framing so the prefix cache keeps working. */
	subject?: string | Subject | null;
	/** Kept from before subjects had kinds: a selection with no conversation behind it reads like pasted text. */
	hasBackground?: boolean;
	tools: boolean;
	image: boolean;
}

/** The system prompt for one chat. It is built from the first subject and never changes afterwards. */
export function systemPromptFor({ subject, hasBackground = true, tools, image }: SystemPromptInput): string {
	// No subject at all (the old call shape) is a selection; an explicit null is a question with images only.
	const kind = subject === undefined ? "selection" : toSubject(subject).kind;
	const rules = [kind === "pasted" || (kind === "selection" && !hasBackground) ? PASTED_SYSTEM_PROMPT : conversationPromptFor(kind)];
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

/** The message a selection was copied from, when the first characters of the selection occur in exactly one recent message. */
export function findOwnerTurn(turns: readonly TranscriptTurn[], selection: string): TranscriptTurn | undefined {
	const needle = normalizeForMatch(selection).slice(0, NEEDLE_CHARS);
	if (needle.length < MIN_NEEDLE_CHARS) return undefined;
	for (let i = turns.length - 1; i >= 0; i--) {
		if (turns[i].role !== "toolResult" && normalizeForMatch(turns[i].text).includes(needle)) return turns[i];
	}
	return undefined;
}

/** Locate the message the selection belongs to and assemble the background block. */
export function buildBackground({ selection, entries, recentCount, excludeAt }: BackgroundInput): Background {
	const turns = scanTranscript(entries).filter((turn) => turn.role !== "toolResult" && turn.at !== excludeAt);
	const owner = selection ? findOwnerTurn(turns, selection) : undefined;

	const picked = new Set<number>();
	for (let i = Math.max(0, turns.length - recentCount); i < turns.length; i++) picked.add(i);
	if (owner) picked.add(turns.indexOf(owner));

	const lines = [...picked]
		.sort((a, b) => a - b)
		.map((i) => {
			const turn = turns[i];
			const tag = turn === owner ? `${turn.role} · the selected passage is from this message` : turn.role;
			const body = turn.text.length > MAX_MESSAGE_CHARS ? `${turn.text.slice(0, MAX_MESSAGE_CHARS)}… (truncated)` : turn.text;
			return `[${tag}]\n${body}`;
		});

	return {
		ownerRole: owner?.role as "user" | "assistant" | undefined,
		ownerAt: owner?.at,
		contextBlock: lines.join("\n\n"),
	};
}

/** The passage as the model sees it. A selection keeps the plain tag; the other kinds say what they are. */
export function passageBlock(subject: string | Subject): string {
	const { kind, text, toolName } = toSubject(subject);
	const source = kind === "selection" ? "" : ` source="${SUBJECT_LABELS[kind]}${toolName ? `: ${toolName}` : ""}"`;
	return `<selection${source}>\n${text.trim()}\n</selection>`;
}

/** The first user message: passage + background + first question. Unchanged across follow-ups. */
export function wrapFirstQuestion(subject: string | Subject | undefined, background: Background | undefined, question: string, imageCount = 0): string {
	const parts: string[] = [];
	const text = toSubject(subject).text;
	if (text) parts.push(passageBlock(toSubject(subject)));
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
	subject: string | Subject | null | undefined,
	background: Background | undefined,
	history: readonly Exchange[],
	question: string,
	images: readonly ImageContent[] = [],
): Message[] {
	// undefined (the old call shape) is an empty selection; null is a question with images only.
	const current = subject === undefined ? toSubject("") : toSubject(subject);
	// The first question fixes the passage and the framing for the whole chat; later turns never rewrite it.
	const first = history.length > 0 ? (history[0].subject === null ? toSubject(null) : history[0].subject ?? current) : current;
	// The first question's images stay with it in every later request; the current question's ride along as before.
	const firstImages = history.length > 0 ? history[0].images ?? [] : images;
	const messages: Message[] = [userMessage(wrapFirstQuestion(first, background, history[0]?.question ?? question, firstImages.length), firstImages)];
	let previous = first;
	// A question about a different passage carries that passage itself, so the earlier messages stay byte-identical.
	const followUp = (next: Subject, text: string, withImages: readonly ImageContent[]): UserMessage => {
		const body = next.text && next.text !== previous.text ? `${passageBlock(next)}\n\n${text}` : text;
		previous = next;
		return userMessage(body, withImages);
	};
	for (let i = 0; i < history.length; i++) {
		messages.push(history[i].answer);
		if (i < history.length - 1) messages.push(followUp(history[i + 1].subject === null ? toSubject(null) : history[i + 1].subject ?? first, history[i + 1].question, []));
	}
	if (history.length > 0) messages.push(followUp(current, question, images));
	return messages;
}
