/**
 * ask-selection configuration: declarative JSON with the defaults kept here.
 * Pure logic with no pi runtime dependency.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isThinkingChoice, type ThinkingChoice } from "./thinking_level.ts";

/** Kept as an alias so existing imports keep working; the full choice set lives in thinking_level.ts. */
export type AskThinkingLevel = ThinkingChoice;

export interface AskSelectionConfig {
	/** "current" follows the main session; otherwise use provider/model-id. */
	model: string;
	/** How many recent main-session messages to attach as background, besides the selected message. */
	contextMessages: number;
	/** Shortcut that opens the overlay. */
	shortcut: string;
	/** Shortcut that opens the thinking-level picker inside the overlay. */
	thinkingShortcut: string;
	/** Shortcut that pastes an image from the clipboard into the question (pi's own paste-image key is honoured as well). */
	imagePasteShortcut: string;
	/** Shortcut that hides the overlay without closing it; the opener shortcut brings it back. */
	minimizeShortcut: string;
	/** Let the explanation model read files through the side chat's read-only tools (read, list_dir, grep). */
	tools: boolean;
	/** Say once, on the first session after installation, what the opener shortcut does. */
	startupHint: boolean;
	/** Reasoning tier for the explanation model. Unset or "default" means the provider default. */
	thinkingLevel?: ThinkingChoice;
}

/** An available model: provider + model id. */
export interface ModelRef {
	provider: string;
	id: string;
}

export type SaveResult = { ok: true } | { ok: false; error: string };

export const DEFAULT_CONFIG: Readonly<AskSelectionConfig> = {
	model: "current",
	contextMessages: 3,
	// alt+e, e for explain. Not alt+q: pi binds that on Windows and WSL ("restore queued messages")
	// and lets an extension take it over silently. test/shortcut_conflicts.test.ts guards the defaults.
	shortcut: "alt+e",
	thinkingShortcut: "alt+t",
	imagePasteShortcut: "alt+v",
	minimizeShortcut: "alt+h",
	tools: true,
	startupHint: true,
};


/** Read the config file and merge it over the defaults. A missing or malformed file falls back to the defaults silently. */
export function loadConfig(path: string): AskSelectionConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return { ...DEFAULT_CONFIG };
	}
	return mergeConfig(parsed);
}

/** "provider/model-id" → ModelRef. The id may itself contain "/" (e.g. openrouter), so only the first slash splits. */
export function parseModelSpec(spec: string): ModelRef | undefined {
	const trimmed = spec.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return undefined;
	return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

export function formatModelRef(ref: ModelRef): string {
	return `${ref.provider}/${ref.id}`;
}

/** Merge a change back into the config file, keeping its other fields. Creates the file if missing. */
export function saveConfig(patch: Partial<AskSelectionConfig>, path: string): SaveResult {
	let tempPath: string | undefined;
	try {
		let existing: Record<string, unknown> = {};
		try {
			const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected a JSON object");
			existing = raw as Record<string, unknown>;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		tempPath = `${path}.${randomUUID()}.tmp`;
		writeFileSync(tempPath, `${JSON.stringify({ ...existing, ...patch }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		renameSync(tempPath, path);
		return { ok: true };
	} catch (error) {
		if (tempPath) {
			try { rmSync(tempPath, { force: true }); } catch { /* Keep the original error. */ }
		}
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export function mergeConfig(raw: unknown, base: Readonly<AskSelectionConfig> = DEFAULT_CONFIG): AskSelectionConfig {
	const merged: AskSelectionConfig = { ...base };
	if (!raw || typeof raw !== "object") return merged;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.model === "string" && obj.model.trim()) merged.model = obj.model.trim();
	if (typeof obj.contextMessages === "number" && Number.isInteger(obj.contextMessages) && obj.contextMessages >= 0) {
		merged.contextMessages = obj.contextMessages;
	}
	if (typeof obj.shortcut === "string" && obj.shortcut.trim()) merged.shortcut = obj.shortcut.trim();
	if (typeof obj.thinkingShortcut === "string" && obj.thinkingShortcut.trim()) merged.thinkingShortcut = obj.thinkingShortcut.trim();
	if (typeof obj.imagePasteShortcut === "string" && obj.imagePasteShortcut.trim()) merged.imagePasteShortcut = obj.imagePasteShortcut.trim();
	if (typeof obj.minimizeShortcut === "string" && obj.minimizeShortcut.trim()) merged.minimizeShortcut = obj.minimizeShortcut.trim();
	if (typeof obj.tools === "boolean") merged.tools = obj.tools;
	if (typeof obj.startupHint === "boolean") merged.startupHint = obj.startupHint;
	if (isThinkingChoice(obj.thinkingLevel)) merged.thinkingLevel = obj.thinkingLevel;
	else delete merged.thinkingLevel;
	return merged;
}
