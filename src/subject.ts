/**
 * What the side chat is about: the selection, the whole message it came from, the assistant's last
 * answer, or the output of its last tool call. Tab cycles through the ones that exist, so the most
 * common questions ("what did it just do?", "what does this error mean?") need no selection at all.
 *
 * Pure logic. index.ts scans the branch once and hands the turns in; the overlay only keeps the list.
 */
import { findOwnerTurn, type Subject, type TranscriptTurn } from "./context_builder.ts";

/** A passage longer than this is cut before it becomes the subject: a tool output can be enormous. */
const MAX_SUBJECT_CHARS = 16_000;

/** The passage for text the user pasted into the overlay: not from the conversation. */
export function pastedSubject(text: string): Subject {
	return { kind: "pasted", text };
}

/** The default subject when nothing was selected: the assistant's last answer, when there is one. */
export function defaultSubject(turns: readonly TranscriptTurn[]): Subject | undefined {
	return subjectOptions(turns, "")[0];
}

/**
 * The subjects Tab offers, in cycle order; the first is the default. Selection first when there is
 * one, then the whole message it belongs to, then the last answer and the last tool result. A kind
 * whose passage equals an earlier one is left out, so cycling never shows the same text twice.
 */
export function subjectOptions(turns: readonly TranscriptTurn[], selection: string): Subject[] {
	const options: Subject[] = [];
	const add = (subject: Subject) => {
		if (options.some((option) => option.text === cut(subject.text))) return;
		options.push({ ...subject, text: cut(subject.text) });
	};
	if (selection) add({ kind: "selection", text: selection });
	const owner = selection ? findOwnerTurn(turns, selection) : undefined;
	if (owner && owner.text !== selection) add({ kind: "message", text: owner.text, at: owner.at });
	const lastAnswer = findLast(turns, "assistant");
	if (lastAnswer) add({ kind: "last-answer", text: lastAnswer.text, at: lastAnswer.at });
	const lastTool = findLast(turns, "toolResult");
	if (lastTool) add({ kind: "last-tool", text: lastTool.text, at: lastTool.at, toolName: lastTool.toolName });
	return options;
}

function findLast(turns: readonly TranscriptTurn[], role: TranscriptTurn["role"]): TranscriptTurn | undefined {
	for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === role) return turns[i];
	return undefined;
}

function cut(text: string): string {
	return text.length > MAX_SUBJECT_CHARS ? `${text.slice(0, MAX_SUBJECT_CHARS)}\n… (truncated)` : text;
}
