/**
 * The one-time hint. A shortcut cannot be discovered from a command list, and the README is read
 * exactly once, so the first start after installation says in one line what the opener does. A marker
 * file next to the config remembers that it was shown; `startupHint: false` in the config turns it off
 * before it ever appears.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const HINT_MARKER = "ask-selection.hint-shown";

/** The line the user sees once. */
export function hintMessage(opener: string): string {
	return `ask-selection: ${opener} asks about a selection — or the last answer — in a side chat that never touches the session`;
}

/**
 * Show the hint when it has not been shown yet. Returns whether it was. A marker that cannot be
 * written makes the hint repeat; that is the user's signal that the agent directory is read-only.
 */
export function showHintOnce(directory: string, notify: (message: string) => void, opener: string): boolean {
	const marker = join(directory, HINT_MARKER);
	try {
		if (existsSync(marker)) return false;
	} catch {
		return false;
	}
	notify(hintMessage(opener));
	try {
		writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
	} catch {
		// See above.
	}
	return true;
}
