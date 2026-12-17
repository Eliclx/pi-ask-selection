/**
 * Overlay geometry: box size and the Q&A viewport's scrolling. Pure math with no pi
 * runtime dependency so it can be unit-tested on its own.
 * Scrolling mirrors pi's own ScrollView: when pinned to the end it follows new content (streaming
 * answers scroll into view); scrolling up stops following, scrolling back to the end resumes it.
 */

export interface ScrollGeometry {
	contentHeight: number;
	viewportHeight: number;
	scrollTop: number;
}

export interface ScrollPosition extends ScrollGeometry {
	followingEnd: boolean;
}

export interface ScrollbarThumb {
	/** Row where the thumb starts, relative to the top of the track. */
	start: number;
	/** Number of rows the thumb spans. */
	length: number;
}

/** The largest valid scroll position; 0 when the content fits the viewport. */
export function maxScrollTop(contentHeight: number, viewportHeight: number): number {
	return Math.max(0, contentHeight - Math.max(0, viewportHeight));
}

/** Re-settle after content or viewport size changes: pin to the end when following, otherwise clamp. */
export function settleScroll(
	scrollTop: number,
	contentHeight: number,
	viewportHeight: number,
	followingEnd: boolean,
): ScrollPosition {
	const max = maxScrollTop(contentHeight, viewportHeight);
	const next = followingEnd ? max : Math.min(Math.max(0, scrollTop), max);
	return { contentHeight, viewportHeight, scrollTop: next, followingEnd: next === max };
}

/** Scroll by a relative number of rows, clamped to the valid range; reaching the end resumes following. */
export function scrollBy(geometry: ScrollGeometry, delta: number): ScrollPosition {
	const max = maxScrollTop(geometry.contentHeight, geometry.viewportHeight);
	const next = Math.min(max, Math.max(0, geometry.scrollTop + Math.trunc(delta)));
	return { contentHeight: geometry.contentHeight, viewportHeight: geometry.viewportHeight, scrollTop: next, followingEnd: next === max };
}

/** Scroll to an absolute position. */
export function scrollTo(geometry: ScrollGeometry, top: number): ScrollPosition {
	return scrollBy(geometry, Math.trunc(top) - geometry.scrollTop);
}

/** Thumb position and length on the track; undefined when the content fits the viewport. */
export function scrollbarThumb(contentHeight: number, viewportHeight: number, scrollTop: number): ScrollbarThumb | undefined {
	const max = maxScrollTop(contentHeight, viewportHeight);
	if (max <= 0 || viewportHeight <= 0) return undefined;
	const length = Math.max(1, Math.min(viewportHeight, Math.round((viewportHeight / contentHeight) * viewportHeight)));
	const start = Math.round((scrollTop / max) * (viewportHeight - length));
	return { start, length };
}

// ---------- Box size ----------

/** Width = 70% of the terminal columns, clamped to [40, 100]: too wide is tiring to read, too narrow can't hold code. */
const WIDTH_RATIO = 0.7;
const MIN_WIDTH = 40;
const MAX_WIDTH = 100;
/** Height cap = 60% of the terminal rows: the box grows with its content up to here, then scrolls. */
const HEIGHT_RATIO = 0.6;
const MIN_HEIGHT = 10;
/** Keep a 2-row margin above and below instead of touching the screen edge. */
const SCREEN_MARGIN_ROWS = 4;

function clamp(value: number, low: number, high: number): number {
	return Math.max(low, Math.min(high, value));
}

export function overlayWidth(terminalColumns: number): number {
	return clamp(Math.floor(terminalColumns * WIDTH_RATIO), MIN_WIDTH, MAX_WIDTH);
}

/** Height cap: 60% of the terminal rows, leaving a margin above and below on small screens. */
export function overlayMaxHeight(terminalRows: number): number {
	const high = Math.max(1, Math.min(terminalRows, 4), terminalRows - SCREEN_MARGIN_ROWS);
	return clamp(Math.floor(terminalRows * HEIGHT_RATIO), Math.min(MIN_HEIGHT, high), high);
}

/** Actual height = just enough for the content, never above the cap. */

/**
 * Whether the box can show at least one line of the source preview on a terminal of `rows` rows.
 * Both the renderer and the submit guard ask this same question, so the guard never depends on a
 * stale value from the previous repaint (e.g. resize followed by Enter before any render).
 * `chromeRows` is the box's fixed rows (title, privacy line, input, hint).
 */
export function canPreviewSource(rows: number, chromeRows: number): boolean {
	return overlayMaxHeight(rows) - chromeRows - 1 > 0;
}

export function fitHeight(contentHeight: number, maxHeight: number): number {
	return Math.max(1, Math.min(Math.max(0, Math.trunc(contentHeight)), Math.trunc(maxHeight)));
}
