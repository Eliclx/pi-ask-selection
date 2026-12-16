/**
 * Paint an opaque background behind an already-styled terminal line.
 *
 * Pi's compositor ends every cell run with a full SGR reset (`\x1b[0m`), and the components inside the
 * box emit their own resets too, so a background wrapped around a whole line does not survive: every
 * reset leaves the cells after it on the terminal's default colour, and the transcript shows through.
 * The only thing that survives is a background applied per visible run, which is what this does.
 *
 * Pure string handling with no pi runtime dependency, so it is unit-tested on its own.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ThemeBg } from "@earendil-works/pi-coding-agent";

/** A theme `bg()` helper. The token type is pi's own, so an unknown token fails at compile time. */
type BackgroundPainter = (token: ThemeBg, text: string) => string;

// Sequences that carry no visible width: SGR (ESC [ … m), OSC hyperlinks (ESC ] … BEL / ESC \), and
// APC runs (ESC _ … ESC \) — pi marks the cursor with an APC after render().
const ANSI = /\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b_[^\x1b]*\x1b\\/g;

/**
 * Return `line` with `bgToken` painted behind every visible cell, padded with painted spaces to
 * `width` columns. Foreground styling is preserved; any background the line already had is replaced.
 */
export function paintBackground(line: string, bgToken: ThemeBg, width: number, bg: BackgroundPainter): string {
	const paint = (text: string) => (text.length === 0 ? "" : bg(bgToken, text));
	// Split into visible runs and the sequences between them. Visible text is painted; sequences pass
	// through untouched so colours and hyperlinks keep working. One trailing reset per run is what the
	// compositor expects, and `bg()` adds it.
	let out = "";
	let last = 0;
	for (const match of line.matchAll(ANSI)) {
		const index = match.index ?? 0;
		if (index > last) out += paint(line.slice(last, index));
		out += match[0];
		last = index + match[0].length;
	}
	if (last < line.length) out += paint(line.slice(last));
	// Measure the *input* line, not the painted output: the painter is allowed to add zero-width
	// sequences, and must not be relied on to do so.
	const used = visibleWidth(line);
	if (used < width) out += paint(" ".repeat(width - used));
	return out;
}

/** Strip every zero-width sequence; used by tests to assert on the visible text only. */
export function plainText(line: string): string {
	return line.replace(ANSI, "");
}
