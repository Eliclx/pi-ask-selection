/**
 * The side chat's read-only tools. Pure Node, so these run without pi: each test builds a small
 * temporary tree and checks what the model would receive.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homedir } from "node:os";
import { test } from "node:test";
import {
	globToRegExp,
	isSensitivePath,
	MAX_GREP_HITS,
	normalizeToolPath,
	runSideTool,
	SIDE_TOOLS,
	toolResultMessage,
} from "../src/side_tools.ts";

/** A throwaway working directory with a few files; `rg` is forced off unless a test opts in. */
function tree(files: Record<string, string | Buffer>): { cwd: string; ctx: { cwd: string; rgPath: string } } {
	const cwd = mkdtempSync(join(tmpdir(), "ask-selection-tools-"));
	for (const [name, body] of Object.entries(files)) {
		const path = join(cwd, name);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, body);
	}
	return { cwd, ctx: { cwd, rgPath: join(cwd, "no-rg-here") } };
}

const textOfResult = (result: { content: Array<{ type: string; text?: string }> }) => result.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");

test("paths resolve the way the model means them: ~, relative, quoted, and a Windows drive on WSL", () => {
	assert.equal(normalizeToolPath("src/a.ts", "/work"), "/work/src/a.ts");
	assert.equal(normalizeToolPath("./src/../b.ts", "/work"), "/work/b.ts");
	assert.equal(normalizeToolPath('"quoted file.txt"', "/work"), "/work/quoted file.txt");
	assert.equal(normalizeToolPath("~/notes.md", "/work"), join(homedir(), "notes.md"));
	// E:\dir\file is how a WSL user types it; the tool reads the mount.
	assert.equal(normalizeToolPath("E:\\file\\other\\说明书.docx", "/work", "linux"), "/mnt/e/file/other/说明书.docx");
	// Not on Linux: left alone (resolved against cwd, which is the best we can do).
	assert.equal(normalizeToolPath("E:\\x", "/work", "darwin"), "/work/E:\\x");
});

test("sensitive paths are refused before anything is opened", () => {
	const refused = [
		join(homedir(), ".ssh", "id_rsa"),
		join(homedir(), ".aws", "credentials"),
		join(homedir(), ".config", "gh", "hosts.yml"),
		"/work/project/.env",
		"/work/project/.env.production",
		"/work/project/deploy.key.pem",
		join(homedir(), ".npmrc"),
		"/work/project/.git/config",
	];
	for (const path of refused) assert.ok(isSensitivePath(path), `should refuse ${path}`);
	const allowed = ["/work/project/.envrc.md", "/work/project/src/read.ts", join(homedir(), ".pi", "agent", "PROFILE.md"), "/work/project/README.md"];
	for (const path of allowed) assert.ok(!isSensitivePath(path), `should allow ${path}`);
});

test("read: numbered lines, offset and limit, and a note about what was not shown", async () => {
	const { cwd, ctx } = tree({ "a.txt": "one\ntwo\nthree\nfour\n" });
	const all = await runSideTool("read", { path: "a.txt" }, ctx);
	assert.equal(all.isError, false);
	assert.deepEqual(all.touched, ["a.txt"]);
	assert.match(textOfResult(all), /^ {5}1  one\n {5}2  two\n {5}3  three\n {5}4  four$/);
	assert.equal(all.summary, "read a.txt (lines 1–4)");

	const slice = await runSideTool("read", { path: "a.txt", offset: 2, limit: 1 }, ctx);
	assert.equal(textOfResult(slice), "     2  two\n… (lines 3–4 not shown; call again with offset 3)");
	assert.equal(slice.summary, "read a.txt (line 2)");
});

test("read: missing files, directories, binaries and sensitive targets come back as readable errors", async () => {
	const { cwd, ctx } = tree({ "bin.dat": Buffer.from([0x50, 0x4b, 0x00, 0x01]), ".env": "TOKEN=secret" });
	mkdirSync(join(cwd, "dir"));
	const missing = await runSideTool("read", { path: "nope.txt" }, ctx);
	assert.equal(missing.isError, true);
	assert.match(textOfResult(missing), /No such file or directory: nope\.txt/);

	const dir = await runSideTool("read", { path: "dir" }, ctx);
	assert.match(textOfResult(dir), /is a directory; use list_dir/);

	const binary = await runSideTool("read", { path: "bin.dat" }, ctx);
	assert.match(textOfResult(binary), /binary file that is not a viewable image/);

	const secret = await runSideTool("read", { path: ".env" }, ctx);
	assert.match(textOfResult(secret), /Refused: "\.env" looks like a credential or secret/);
	assert.deepEqual(secret.touched, [], "a refused read reports nothing as read");

	const unknown = await runSideTool("bash", { command: "rm -rf /" }, ctx);
	assert.equal(unknown.isError, true);
	assert.match(textOfResult(unknown), /not one of the available tools/);
});

test("read: a symlink that points into a sensitive directory is refused too", async () => {
	const { cwd, ctx } = tree({ "innocent.txt": "nothing" });
	const secretDir = join(cwd, ".ssh");
	mkdirSync(secretDir);
	writeFileSync(join(secretDir, "id_ed25519"), "KEY");
	symlinkSync(join(secretDir, "id_ed25519"), join(cwd, "link"));
	const result = await runSideTool("read", { path: "link" }, ctx);
	assert.equal(result.isError, true);
	assert.match(textOfResult(result), /Refused/);
});

test("read: an image file comes back as an image block, with the host's normaliser applied", async () => {
	// A 1x1 PNG.
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
	const { ctx } = tree({ "shot.png": png, "big.png": Buffer.alloc(5 * 1024 * 1024 + 1) });
	const seen: Array<[string, string]> = [];
	const result = await runSideTool("read", { path: "shot.png" }, { ...ctx, processImage: async (bytes, mimeType) => { seen.push([String(bytes.length), mimeType]); return { data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" }; } });
	assert.equal(result.isError, false);
	assert.deepEqual(seen, [[String(png.length), "image/png"]]);
	const image = result.content.find((c) => c.type === "image");
	assert.ok(image && image.type === "image");
	assert.equal(image.mimeType, "image/png");
	assert.equal(Buffer.from(image.data, "base64").equals(png), true);
	assert.equal(result.summary, "view shot.png");

	const tooBig = await runSideTool("read", { path: "big.png" }, ctx);
	assert.equal(tooBig.isError, true);
	assert.match(textOfResult(tooBig), /images are limited to 5 MB/);
});

test("list_dir: folders first with sizes, and a note when entries are cut off", async () => {
	const { cwd, ctx } = tree({ "b.txt": "xx", "a.md": "x", "z/keep.txt": "" });
	const result = await runSideTool("list_dir", {}, ctx);
	assert.equal(textOfResult(result), "z/\na.md  (1 B)\nb.txt  (2 B)");
	assert.equal(result.summary, "list . (3 entries)");

	const nested = await runSideTool("list_dir", { path: "z" }, ctx);
	assert.equal(textOfResult(nested), "keep.txt  (0 B)");

	const missing = await runSideTool("list_dir", { path: "nope" }, ctx);
	assert.match(textOfResult(missing), /No such directory: nope/);

	mkdirSync(join(cwd, ".aws"));
	const refused = await runSideTool("list_dir", { path: ".aws" }, ctx);
	assert.match(textOfResult(refused), /Refused/);
});

test("grep: hits with file and line, glob and ignore-case filters, capped at maxResults", async () => {
	const { cwd, ctx } = tree({
		"src/a.ts": "const alpha = 1;\nconst Beta = 2;\nalphaAgain();\n",
		"src/b.ts": "const alpha = 3;\n",
		"src/c.md": "alpha in markdown\n",
	});
	const all = await runSideTool("grep", { pattern: "alpha" }, ctx);
	assert.deepEqual(all.touched, ["src/a.ts", "src/b.ts", "src/c.md"]);
	assert.match(textOfResult(all), /^src\/a\.ts:1: const alpha = 1;\nsrc\/a\.ts:3: alphaAgain\(\);/);
	assert.match(textOfResult(all), /\(4 matches\)$/);
	assert.equal(all.summary, 'grep "alpha" → 4 matches');

	const onlyTs = await runSideTool("grep", { pattern: "alpha", glob: "*.ts" }, ctx);
	assert.deepEqual(onlyTs.touched, ["src/a.ts", "src/b.ts"]);

	const caseSensitive = await runSideTool("grep", { pattern: "beta" }, ctx);
	assert.equal(caseSensitive.touched.length, 0);
	const insensitive = await runSideTool("grep", { pattern: "beta", ignoreCase: true }, ctx);
	assert.deepEqual(insensitive.touched, ["src/a.ts"]);

	const capped = await runSideTool("grep", { pattern: "alpha", maxResults: 1 }, ctx);
	assert.match(textOfResult(capped), /\(1 match, stopped at the first 1\)/);

	const invalid = await runSideTool("grep", { pattern: "(unclosed" }, ctx);
	assert.equal(invalid.isError, true);
	assert.match(textOfResult(invalid), /Invalid regular expression/);
});

test("grep: the fallback walk skips hidden files, secrets, node_modules and binaries", async () => {
	const { cwd, ctx } = tree({
		"src/ok.ts": "needle here\n",
		".env": "needle=secret\n",
		"src/.hidden.ts": "needle\n",
		"node_modules/pkg/index.js": "needle\n",
		"bin.dat": Buffer.from("needle\u0000\u0000"),
	});
	mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
	const result = await runSideTool("grep", { pattern: "needle" }, ctx);
	assert.deepEqual(result.touched, ["src/ok.ts"]);
	assert.ok(!textOfResult(result).includes("secret"), "a secret must never reach the model, not even via grep");
});

test("grep: ripgrep is used when available and its results are kept as they are", async () => {
	const { cwd } = tree({ "src/a.ts": "alpha\n", ".hidden.ts": "alpha\n" });
	const result = await runSideTool("grep", { pattern: "alpha" }, { cwd });
	if (result.touched.length === 0) return; // no ripgrep on this machine: the fallback is covered above
	assert.deepEqual(result.touched, ["src/a.ts"], "ripgrep skips hidden files by default");
});

test("grep: an aborted call stops immediately", async () => {
	const { cwd } = tree({ "a.txt": "alpha\n".repeat(1000) });
	const controller = new AbortController();
	controller.abort();
	const result = await runSideTool("grep", { pattern: "alpha" }, { cwd, signal: controller.signal });
	assert.equal(result.isError, false);
});

test("globToRegExp and the tool-result message have the shape pi-ai expects", () => {
	// The regex anchors the whole path; matching a bare file name is matchesGlob's job (covered through the grep tests).
	assert.ok(globToRegExp("*.ts").test("a.ts") && !globToRegExp("*.ts").test("a.tsx") && !globToRegExp("*.ts").test("src/a.ts"));
	assert.ok(globToRegExp("src/**/*.ts").test("src/deep/x.ts"));
	const message = toolResultMessage({ id: "call_1", name: "read" }, { content: [{ type: "text", text: "ok" }], isError: false, touched: ["a"], summary: "read a" });
	assert.equal(message.role, "toolResult");
	assert.equal(message.toolCallId, "call_1");
	assert.equal(message.toolName, "read");
	assert.equal(message.isError, false);
	assert.equal(typeof message.timestamp, "number");
	assert.deepEqual(SIDE_TOOLS.map((tool) => tool.name), ["read", "list_dir", "grep"]);
	assert.ok(MAX_GREP_HITS > 0);
});
