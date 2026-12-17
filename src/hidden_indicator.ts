/**
 * The reminder that the ask overlay is hidden, not closed.
 *
 * pi hides an overlay completely: nothing is drawn and the main editor gets its keys back, so a
 * side chat is easy to forget. For as long as the overlay is hidden the extension therefore shows a
 * one-line widget above the editor: what is in the hidden chat, whether an answer arrived since it
 * was hidden, and the key that brings it back. The line doubles as a button — a click restores the
 * overlay.
 *
 * This module knows nothing about the overlay or pi's extension API. index.ts feeds it the current
 * state through a reader and a restore callback; the text functions are pure so they are testable
 * on their own.
 */
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** What the reminder line should say about the hidden chat. */
export interface HiddenIndicatorState {
	/** A request is running right now. */
	busy: boolean;
	/** Completed question/answer pairs in the hidden chat. */
	turns: number;
	/** An answer arrived after the overlay was hidden. */
	fresh: boolean;
	/** The first line of the newest answer, for a glance without restoring; see `answerPreview`. */
	preview: string | undefined;
	/** The newest answer was an error. */
	failed: boolean;
	/** What the model is doing at this moment ("read src/a.ts"), when anything. */
	activity: string | undefined;
	/** Label of the key that brings the overlay back, e.g. "Alt+H". */
	restoreKey: string;
}

/** Colours the two kinds of text on the line; index.ts binds it to the pi theme. */
export type IndicatorStyle = (part: "accent" | "muted", text: string) => string;

const ICON = "🙈";
const TITLE = "ask hidden";
const SEPARATOR = " · ";
/** Below this many columns a cut preview would say nothing; the status alone is clearer. */
const MIN_PREVIEW_COLS = 12;
/** The preview never runs past this many characters; the line cuts it further as needed. */
const PREVIEW_CHARS = 80;

/**
 * The first line of an answer, as something to glance at: Markdown markers dropped, whitespace
 * collapsed, cut to `PREVIEW_CHARS` characters. Empty for an answer without text.
 */
export function answerPreview(answer: string): string | undefined {
	for (const raw of answer.split("\n")) {
		const line = raw
			.replace(/```\w*|[*_`#>|~]+/g, "")
			.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
			.replace(/\s+/g, " ")
			.trim();
		if (!line) continue;
		return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
	}
	return undefined;
}

/** One phrase for the state of the hidden chat: "nothing asked yet" when there is nothing worth saying. */
function statusText(state: HiddenIndicatorState): string {
	if (state.busy) return state.activity ? `answering… (${state.activity})` : "answering…";
	if (state.fresh) return state.failed ? "⚠ request failed" : "✔ new answer";
	if (state.turns > 0) return `${state.turns} answer${state.turns === 1 ? "" : "s"}`;
	return "nothing asked yet";
}

/**
 * The phrases of the line in display order, together fitting `width`.
 *
 * The title and the key hint are always there. The rest goes in this order when the terminal is
 * narrow: the click hint, then the answer preview is cut to what fits, then it is dropped, then the
 * status itself. A status that says nothing ("nothing asked yet") is dropped before the click hint.
 */
export function hiddenIndicatorParts(state: HiddenIndicatorState, width: number): string[] {
	const title = `${ICON} ${TITLE}`;
	const key = `${state.restoreKey} restores`;
	const status = statusText(state);
	const preview = state.fresh && !state.failed && state.preview ? `: ${state.preview}` : "";
	const join = (parts: string[]) => parts.join(SEPARATOR);
	const fits = (parts: string[]) => visibleWidth(join(parts)) <= width;

	if (fits([title, status + preview, key, "click to restore"])) return [title, status + preview, key, "click to restore"];
	if (fits([title, status + preview, key])) return [title, status + preview, key];
	if (preview) {
		// Cut the preview to the room that is left rather than lose it: a few words are enough to decide
		// whether the answer is worth coming back for.
		const room = width - visibleWidth(join([title, status, key]));
		// The preview is plain text, so the resets truncateToWidth wraps around its ellipsis can simply go.
		if (room >= MIN_PREVIEW_COLS) return [title, `${status}: ${truncateToWidth(state.preview ?? "", room - 2, "...").replace(/\x1b\[[0-9;]*m/g, "")}`, key];
	}
	if (fits([title, status, key, "click to restore"])) return [title, status, key, "click to restore"];
	if (fits([title, status, key])) return [title, status, key];
	return [title, key];
}

/** The whole line as plain text, cut to `width` with pi's usual "..." when even the essentials do not fit. */
export function hiddenIndicatorText(state: HiddenIndicatorState, width: number): string {
	return truncateToWidth(hiddenIndicatorParts(state, width).join(SEPARATOR), width);
}

/** The pi-tui component pi renders above the editor while the overlay is hidden. */
export class HiddenIndicator implements Component {
	private readonly read: () => HiddenIndicatorState;
	private readonly style: IndicatorStyle;
	private readonly onRestore: () => void;

	// Explicit fields, not parameter properties: pi loads extensions with Node's strip-only TypeScript
	// transform, which does not support them.
	constructor(read: () => HiddenIndicatorState, style: IndicatorStyle, onRestore: () => void) {
		this.read = read;
		this.style = style;
		this.onRestore = onRestore;
	}

	/** Nothing is cached between frames; the line is read fresh from the state on every render. */
	invalidate(): void {}

	render(width: number): string[] {
		const parts = hiddenIndicatorParts(this.read(), width);
		const text = parts
			.map((part, index) => this.style(index === 0 ? "accent" : "muted", part))
			.join(this.style("muted", SEPARATOR));
		// Padded to the full width: the whole row is the click target.
		return [truncateToWidth(text, width, "...", true)];
	}

	/** Any left click on the line restores the overlay; the line is its own hit area. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.onRestore();
		return { handled: true };
	}
}
