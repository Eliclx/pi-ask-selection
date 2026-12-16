import { stripVTControlCharacters } from "node:util";

interface SelectionReader {
	getActiveSelectionText?: () => string | undefined;
}

function cleanText(raw: string): string | undefined {
	const text = stripVTControlCharacters(raw)
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "    ")
		.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
		.trim();
	return text || undefined;
}

/** Pi 1.10 internal fullscreen API. Do not fall back to reading the clipboard. */
export function readSelection(tui: unknown): string | undefined {
	const reader = tui as SelectionReader | null | undefined;
	try {
		const text = reader?.getActiveSelectionText?.();
		return typeof text === "string" ? cleanText(text) : undefined;
	} catch {
		return undefined;
	}
}

/** Pi's terminal delivers each explicit bracketed paste as one input event. */
export function readPastedSelection(data: string): string | undefined {
	const start = "\x1b[200~";
	const end = "\x1b[201~";
	if (!data.startsWith(start) || !data.endsWith(end)) return undefined;
	return cleanText(data.slice(start.length, -end.length));
}
