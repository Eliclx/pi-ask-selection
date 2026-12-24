import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEFAULT_CONFIG } from "../src/config.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * The keys pi binds by default on one of its two platform sets, as `key → keybinding id`.
 *
 * Collected from pi's real keybindings module in a child process with `process.platform` overridden,
 * because that module resolves its platform variants once, at load time. No fallback and no
 * hard-coded list: if pi's module cannot be loaded, the test fails loudly.
 */
async function piDefaultKeys(platform: "win32" | "darwin"): Promise<Map<string, string>> {
	const script = `
		Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
		const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
		const mod = await import(new URL("core/keybindings.js", entry).href);
		const out = [];
		for (const [id, definition] of Object.entries(mod.KEYBINDINGS)) {
			for (const key of [].concat(definition.defaultKeys ?? [])) out.push([String(key).toLowerCase(), id]);
		}
		console.log(JSON.stringify(out));
	`;
	const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", script], { cwd: projectRoot });
	const keys = new Map<string, string>(JSON.parse(stdout));
	assert.ok(keys.size > 20, `pi's keybindings look empty for ${platform} (${keys.size} keys) — the check below would prove nothing`);
	return keys;
}

// An extension shortcut that lands on one of pi's own keys takes it over silently: pi neither warns
// nor skips it. The first default, alt+q, was exactly that on Windows and WSL (pi's "restore queued
// messages"), which is why every default that is registered globally is checked against both sets.
// Keys used only inside the overlay (alt+m, alt+t, alt+v) are not registered with pi and cannot shadow it.
test("defaults: no globally registered key is one of pi's own, on Windows/WSL or on macOS/Linux", async () => {
	const [windows, unix] = await Promise.all([piDefaultKeys("win32"), piDefaultKeys("darwin")]);
	for (const key of [DEFAULT_CONFIG.shortcut, DEFAULT_CONFIG.minimizeShortcut]) {
		for (const [label, keys] of [["Windows/WSL", windows], ["macOS/Linux", unix]] as const) {
			assert.ok(!keys.has(key), `${key} is pi's "${keys.get(key)}" on ${label}; pi would let this extension override it without a word`);
		}
	}
});
