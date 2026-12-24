import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HINT_MARKER, hintMessage, showHintOnce } from "../src/first_run_hint.ts";

test("first-run hint: shown once per agent directory, then remembered by a marker file", () => {
	const dir = mkdtempSync(join(tmpdir(), "ask-selection-hint-"));
	try {
		const shown: string[] = [];
		assert.equal(showHintOnce(dir, (message) => shown.push(message), "Alt+E"), true);
		assert.equal(showHintOnce(dir, (message) => shown.push(message), "Alt+E"), false, "the second session says nothing");
		assert.deepEqual(shown, [hintMessage("Alt+E")]);
		assert.match(shown[0], /^ask-selection: Alt\+E asks about a selection/);
		assert.match(readFileSync(join(dir, HINT_MARKER), "utf8"), /^\d{4}-\d{2}-\d{2}T/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("first-run hint: a marker that exists silences it, whatever its content; a missing directory shows it and moves on", () => {
	const dir = mkdtempSync(join(tmpdir(), "ask-selection-hint-"));
	try {
		writeFileSync(join(dir, HINT_MARKER), "");
		assert.equal(showHintOnce(dir, () => assert.fail("must not notify"), "Alt+E"), false);
		let shown = 0;
		assert.equal(showHintOnce(join(dir, "missing"), () => shown++, "Alt+E"), true, "nothing to remember it in, so it shows");
		assert.equal(shown, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
