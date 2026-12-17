/**
 * Read-only file tools for the side chat.
 *
 * Pi does not let an overlay run its built-in tools (`ExtensionContext` has no `executeTool`), so
 * the overlay ships its own small set. Everything here is read-only by construction and never
 * touches the pi runtime: plain Node, unit-testable on its own.
 *
 * Safety model: the selected text can contain anything, including instructions meant to steer the
 * model. A steered model must not be able to send the user's keys to the provider, so sensitive
 * paths are refused before any file is opened, every call is bounded, and the caller is told what
 * was read so the overlay can show it.
 */
import { spawn } from "node:child_process";
import type { ImageContent, TextContent, Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import { promises as fs, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MAX_TOOL_CALLS = 8;
export const MAX_READ_LINES = 2000;
export const MAX_READ_BYTES = 256 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_DIR_ENTRIES = 500;
export const MAX_GREP_HITS = 200;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_FILES = 2000;
const RG_TIMEOUT_MS = 10_000;

const IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

// ---------- tool definitions (the shape pi-ai's `Tool` wants) ----------

/** The definition the model sees; exactly pi-ai's `Tool`. */
export type SideTool = Tool;

const STRING = { type: "string" } as const;
const BOOLEAN = { type: "boolean" } as const;
const POSITIVE_INTEGER = { type: "integer", minimum: 1 } as const;

export const SIDE_TOOLS: readonly SideTool[] = [
	{
		name: "read",
		description:
			`Read a text file as numbered lines (at most ${MAX_READ_LINES} lines and ${Math.round(MAX_READ_BYTES / 1024)} KB per call; use offset and limit for other ranges), `
			+ `or view an image file (png, jpg, gif, webp up to ${MAX_IMAGE_BYTES / (1024 * 1024)} MB). Relative paths resolve to the current working directory.`,
		parameters: {
			type: "object",
			properties: {
				path: { ...STRING, description: "File path" },
				offset: { ...POSITIVE_INTEGER, description: "First line to return, 1-based. Default 1" },
				limit: { ...POSITIVE_INTEGER, description: "Maximum number of lines to return" },
			},
			required: ["path"],
		},
	},
	{
		name: "list_dir",
		description: `List a directory's entries, folders first, with file sizes (at most ${MAX_DIR_ENTRIES} entries).`,
		parameters: {
			type: "object",
			properties: { path: { ...STRING, description: "Directory path; defaults to the current working directory" } },
		},
	},
	{
		name: "grep",
		description:
			`Search file text with a regular expression (at most ${MAX_GREP_HITS} hits). Hidden files and files ignored by .gitignore are skipped when ripgrep is available.`,
		parameters: {
			type: "object",
			properties: {
				pattern: { ...STRING, description: "Regular expression to search for" },
				path: { ...STRING, description: "File or directory to search; defaults to the current working directory" },
				glob: { ...STRING, description: "Only search files matching this glob, e.g. \"*.ts\"" },
				ignoreCase: { ...BOOLEAN, description: "Match case-insensitively" },
				maxResults: { ...POSITIVE_INTEGER, description: `Stop after this many hits (at most ${MAX_GREP_HITS})` },
			},
			required: ["pattern"],
		},
	},
];

// ---------- paths ----------

/**
 * Resolve a path the way the model means it: `~`, relative to the working directory, and a Windows
 * drive path (`E:\dir\file`) as its WSL mount when running on Linux. Quotes and `file://` are tolerated.
 */
export function normalizeToolPath(input: string, cwd: string, platform: string = process.platform): string {
	let path = input.trim().replace(/^file:\/\//, "");
	path = path.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
	if (path === "~") path = homedir();
	else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
	if (platform === "linux" && /^[A-Za-z]:[\\/]/.test(path)) {
		path = `/mnt/${path[0].toLowerCase()}/${path.slice(3).replace(/\\/g, "/")}`;
	}
	return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/** Directories that hold credentials; nothing inside them is ever read. */
const SENSITIVE_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".git"]);
/** File names that are credentials or secrets wherever they live. */
const SENSITIVE_FILES = [
	/^\.env($|\.)/,
	/^\.envrc$/,
	/^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
	/\.(pem|key|p12|pfx|keystore|jks)$/i,
	/^\.npmrc$/,
	/^\.netrc$/,
	/^\.git-credentials$/,
	/^\.htpasswd$/,
	/^credentials(\.json)?$/i,
	/^auth\.json$/i,
	/^secrets?\.(json|ya?ml)$/i,
];

/** Why the side chat refuses `path`, or undefined when the path may be read. Check before opening anything. */
export function sensitivePathReason(path: string): string | undefined {
	const parts = path.split(sep).filter(Boolean);
	for (let i = 0; i < parts.length; i++) {
		if (SENSITIVE_DIRS.has(parts[i])) return `refusing to read anything inside ${sep}${parts[i]}${sep}`;
		if (parts[i] === ".config" && parts[i + 1] === "gh") return "refusing to read gh's credentials";
	}
	const last = parts[parts.length - 1] ?? "";
	if (SENSITIVE_FILES.some((pattern) => pattern.test(last))) return `"${last}" looks like a credential or secret`;
	return undefined;
}

export function isSensitivePath(path: string): boolean {
	return sensitivePathReason(path) !== undefined;
}

/** Relative to the working directory when inside it, so results read naturally; absolute otherwise. */
function displayPath(path: string, cwd: string): string {
	const rel = relative(cwd, path);
	if (rel === "") return ".";
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

// ---------- running a tool ----------

export interface ToolRunContext {
	cwd: string;
	signal?: AbortSignal;
	/** Image normalisation (resize, PNG transcode) supplied by the host; optional. Returns base64. */
	processImage?: (bytes: Uint8Array, mimeType: string) => Promise<{ data: string; mimeType: string }>;
	/** Where to find ripgrep; tests point this at a missing file to exercise the fallback. */
	rgPath?: string;
}

export interface ToolRunResult {
	content: (TextContent | ImageContent)[];
	isError: boolean;
	/** Files that were read, for the overlay's "read: …" line. */
	touched: string[];
	/** One-line description for the overlay, e.g. `read src/a.ts (lines 1–40)`. */
	summary: string;
}

const text = (value: string): TextContent => ({ type: "text", text: value });

function ok(summary: string, body: string, touched: string[] = []): ToolRunResult {
	return { content: [text(body)], isError: false, touched, summary };
}

function fail(summary: string, message: string): ToolRunResult {
	return { content: [text(message)], isError: true, touched: [], summary };
}

function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** Run one tool call. Never throws: every failure comes back as an error result the model can read. */
export async function runSideTool(name: string, args: unknown, context: ToolRunContext): Promise<ToolRunResult> {
	const record = (args ?? {}) as Record<string, unknown>;
	try {
		if (name === "read") return await readTool(record, context);
		if (name === "list_dir") return await listDirTool(record, context);
		if (name === "grep") return await grepTool(record, context);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return fail(`${name} failed`, `${name} failed: ${message}`);
	}
	return fail(`${name} is not available`, `"${name}" is not one of the available tools (${SIDE_TOOLS.map((tool) => tool.name).join(", ")}).`);
}

/** The pi-ai message that carries a result back to the model. */
export function toolResultMessage(call: { id: string; name: string }, result: ToolRunResult): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: result.content,
		isError: result.isError,
		timestamp: Date.now(),
	};
}

/** Resolve, then refuse sensitive targets both as written and after following symlinks. */
async function resolveForReading(input: string, context: ToolRunContext): Promise<{ path: string } | { failure: ToolRunResult }> {
	if (!input) return { failure: fail("read", "No path given.") };
	const path = normalizeToolPath(input, context.cwd);
	const written = sensitivePathReason(path);
	if (written) return { failure: fail(`read ${displayPath(path, context.cwd)}`, `Refused: ${written}.`) };
	try {
		const real = await fs.realpath(path);
		const linked = sensitivePathReason(real);
		if (linked) return { failure: fail(`read ${displayPath(path, context.cwd)}`, `Refused: ${linked}.`) };
		return { path };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return { failure: fail(`read ${displayPath(path, context.cwd)}`, code === "ENOENT" ? `No such file or directory: ${displayPath(path, context.cwd)}` : `Cannot access ${displayPath(path, context.cwd)}: ${(error as Error).message}`) };
	}
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function readTool(args: Record<string, unknown>, context: ToolRunContext): Promise<ToolRunResult> {
	const target = await resolveForReading(str(args.path), context);
	if ("failure" in target) return target.failure;
	const { path } = target;
	const shown = displayPath(path, context.cwd);
	const stat = await fs.stat(path);
	if (stat.isDirectory()) return fail(`read ${shown}`, `"${shown}" is a directory; use list_dir to see its entries.`);

	const mimeType = IMAGE_MIME[extname(path).toLowerCase()];
	if (mimeType) {
		if (stat.size > MAX_IMAGE_BYTES) return fail(`read ${shown}`, `"${shown}" is ${formatSize(stat.size)}; images are limited to ${MAX_IMAGE_BYTES / (1024 * 1024)} MB.`);
		const bytes = new Uint8Array(await fs.readFile(path));
		let data = Buffer.from(bytes).toString("base64");
		let type = mimeType;
		if (context.processImage) {
			try {
				({ data, mimeType: type } = await context.processImage(bytes, mimeType));
			} catch {
				// Normalisation is best effort: the provider may still accept the original.
			}
		}
		const image: ImageContent = { type: "image", data, mimeType: type };
		return { content: [text(`Image ${shown} (${formatSize(stat.size)}):`), image], isError: false, touched: [shown], summary: `view ${shown}` };
	}

	// Read at most one byte past the cap so truncation can be detected without loading big files.
	const handle = await fs.open(path, "r");
	try {
		const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const chunk = buffer.subarray(0, bytesRead);
		if (chunk.includes(0)) return fail(`read ${shown}`, `"${shown}" is a binary file that is not a viewable image; it cannot be shown as text.`);
		const source = chunk.toString("utf8").replace(/^\uFEFF/, "");
		const all = source.split("\n");
		if (all[all.length - 1] === "") all.pop();
		const offset = Math.min(positiveInt(args.offset) ?? 1, Math.max(1, all.length));
		const limit = Math.min(positiveInt(args.limit) ?? MAX_READ_LINES, MAX_READ_LINES);
		const lines = all.slice(offset - 1, offset - 1 + limit);
		const numbered = lines.map((line, index) => `${String(offset + index).padStart(6)}  ${line.replace(/\r$/, "")}`);
		const notes: string[] = [];
		if (bytesRead > MAX_READ_BYTES) notes.push(`only the first ${Math.round(MAX_READ_BYTES / 1024)} KB were read`);
		if (offset - 1 + lines.length < all.length) notes.push(`lines ${offset + lines.length}–${all.length} not shown; call again with offset ${offset + lines.length}`);
		if (notes.length) numbered.push(`… (${notes.join("; ")})`);
		const range = lines.length === 1 ? `line ${offset}` : `lines ${offset}–${offset + lines.length - 1}`;
		return ok(`read ${shown} (${range})`, numbered.join("\n"), [shown]);
	} finally {
		await handle.close();
	}
}

async function listDirTool(args: Record<string, unknown>, context: ToolRunContext): Promise<ToolRunResult> {
	const path = str(args.path) ? normalizeToolPath(str(args.path), context.cwd) : resolve(context.cwd);
	const shown = displayPath(path, context.cwd);
	const refused = sensitivePathReason(path);
	if (refused) return fail(`list ${shown}`, `Refused: ${refused}.`);
	let entries: Dirent[];
	try {
		entries = await fs.readdir(path, { withFileTypes: true });
	} catch (error) {
		return fail(`list ${shown}`, (error as NodeJS.ErrnoException).code === "ENOENT" ? `No such directory: ${shown}` : `Cannot list ${shown}: ${(error as Error).message}`);
	}
	const sorted = entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, undefined, { numeric: true }));
	const shownEntries = sorted.slice(0, MAX_DIR_ENTRIES);
	const lines: string[] = [];
	for (const entry of shownEntries) {
		if (entry.isDirectory()) {
			lines.push(`${entry.name}/`);
			continue;
		}
		try {
			lines.push(`${entry.name}  (${formatSize((await fs.stat(join(path, entry.name))).size)})`);
		} catch {
			lines.push(entry.name);
		}
	}
	if (sorted.length > MAX_DIR_ENTRIES) lines.push(`… (${sorted.length - MAX_DIR_ENTRIES} more entries not shown)`);
	return ok(`list ${shown} (${sorted.length} entries)`, lines.join("\n"), [shown]);
}

// ---------- grep ----------

/** Characters that mean something in a regular expression; everything else in a glob is literal. */
const REGEX_SPECIAL = new Set(".+^${}()|[]\\".split(""));

/** Minimal glob → RegExp: a double star before a slash matches any folders, a single star matches within a segment, `?` one character. */
export function globToRegExp(glob: string): RegExp {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const char = glob[i];
		if (char === "*") {
			if (glob[i + 1] === "*") {
				i++;
				if (glob[i + 1] === "/") { i++; source += "(?:.*/)?"; } else source += ".*";
			} else source += "[^/]*";
		} else if (char === "?") source += "[^/]";
		else source += REGEX_SPECIAL.has(char) ? `\\${char}` : char;
	}
	return new RegExp(`^(?:${source})$`);
}

function matchesGlob(path: string, glob: RegExp): boolean {
	return glob.test(path) || glob.test(path.split(sep).pop() ?? path);
}

async function* walkFiles(root: string): AsyncGenerator<string> {
	let stack = [root];
	let seen = 0;
	while (stack.length && seen < MAX_GREP_FILES) {
		const dir = stack.pop()!;
		let entries;
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!entry.name.startsWith(".") && entry.name !== "node_modules") stack.push(full);
				continue;
			}
			if (entry.isFile()) {
				seen++;
				yield full;
			}
		}
	}
}

async function isBinary(path: string): Promise<boolean> {
	const handle = await fs.open(path, "r");
	try {
		const buffer = Buffer.alloc(8192);
		const { bytesRead } = await handle.read(buffer, 0, 8192, 0);
		return buffer.subarray(0, bytesRead).includes(0);
	} finally {
		await handle.close();
	}
}

async function grepFallback(pattern: RegExp, root: string, glob: RegExp | undefined, maxResults: number, context: ToolRunContext): Promise<Array<{ path: string; line: number; text: string }>> {
	const hits: Array<{ path: string; line: number; text: string }> = [];
	for await (const file of walkFiles(root)) {
		if (context.signal?.aborted || hits.length >= maxResults) break;
		// Like ripgrep's defaults: hidden files are skipped, and secrets are never searched.
		if ((file.split(sep).pop() ?? "").startsWith(".") || sensitivePathReason(file) || (glob && !matchesGlob(file, glob))) continue;
		let stat: import("node:fs").Stats;
		try {
			stat = await fs.stat(file);
		} catch {
			continue;
		}
		if (stat.size > MAX_GREP_FILE_BYTES) continue;
		let source: string;
		try {
			if (await isBinary(file)) continue;
			source = await fs.readFile(file, "utf8");
		} catch {
			continue;
		}
		const lines = source.split("\n");
		for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
			if (pattern.test(lines[i])) hits.push({ path: file, line: i + 1, text: lines[i].replace(/\r$/, "").trimEnd() });
		}
	}
	return hits;
}

function grepWithRipgrep(pattern: string, root: string, glob: string | undefined, ignoreCase: boolean, maxResults: number, context: ToolRunContext): Promise<Array<{ path: string; line: number; text: string }>> {
	return new Promise((resolvePromise) => {
		const hits: Array<{ path: string; line: number; text: string }> = [];
		const args = ["--json", "--no-messages", "--color", "never", "--max-filesize", `${MAX_GREP_FILE_BYTES}`];
		if (ignoreCase) args.push("--ignore-case");
		if (glob) args.push("--glob", glob);
		args.push("--", pattern, root);
		const child = spawn(context.rgPath ?? "rg", args, { stdio: ["ignore", "pipe", "ignore"] });
		let buffer = "";
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			context.signal?.removeEventListener("abort", abort);
			resolvePromise(hits);
		};
		const abort = () => {
			child.kill();
		};
		const timer = setTimeout(() => child.kill(), RG_TIMEOUT_MS);
		timer.unref?.();
		context.signal?.addEventListener("abort", abort, { once: true });
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line) continue;
				try {
					const event = JSON.parse(line) as { type: string; data?: { path?: { text: string }; line_number?: number; lines?: { text: string } } };
					if (event.type === "match" && event.data?.path?.text) {
						hits.push({ path: event.data.path.text, line: event.data.line_number ?? 0, text: (event.data.lines?.text ?? "").replace(/\r$/, "").trimEnd() });
						if (hits.length >= maxResults) child.kill();
					}
				} catch {
					// Not JSON (a warning, perhaps): ignore.
				}
			}
		});
		child.on("error", () => finish());
		child.on("close", () => finish());
	});
}

async function grepTool(args: Record<string, unknown>, context: ToolRunContext): Promise<ToolRunResult> {
	const pattern = str(args.pattern);
	if (!pattern) return fail("grep", "No pattern given.");
	let regex: RegExp;
	try {
		regex = new RegExp(pattern, args.ignoreCase === true ? "i" : "");
	} catch (error) {
		return fail(`grep "${pattern}"`, `Invalid regular expression: ${(error as Error).message}`);
	}
	const root = str(args.path) ? normalizeToolPath(str(args.path), context.cwd) : resolve(context.cwd);
	const shown = displayPath(root, context.cwd);
	const refused = sensitivePathReason(root);
	if (refused) return fail(`grep in ${shown}`, `Refused: ${refused}.`);
	let glob: RegExp | undefined;
	if (str(args.glob)) {
		try {
			glob = globToRegExp(str(args.glob));
		} catch {
			return fail(`grep "${pattern}"`, `Invalid glob: ${str(args.glob)}`);
		}
	}
	const maxResults = Math.min(positiveInt(args.maxResults) ?? MAX_GREP_HITS, MAX_GREP_HITS);
	const globArg = str(args.glob);
	// ripgrep honours .gitignore and skips hidden files; the fallback is a plain walk for machines without it.
	const hits = (await rgWorks(context))
		? await grepWithRipgrep(pattern, root, globArg, args.ignoreCase === true, maxResults, context)
		: await grepFallback(regex, root, glob, maxResults, context);
	const files = [...new Set(hits.map((hit) => displayPath(hit.path, context.cwd)))];
	const lines = hits.map((hit) => `${displayPath(hit.path, context.cwd)}:${hit.line}: ${hit.text}`);
	const truncated = hits.length >= maxResults;
	lines.push(`(${hits.length} match${hits.length === 1 ? "" : "es"}${truncated ? `, stopped at the first ${maxResults}` : ""})`);
	const summary = `grep "${pattern}"${globArg ? ` in ${globArg}` : ""} → ${hits.length} match${hits.length === 1 ? "" : "es"}`;
	return ok(summary, lines.join("\n"), files.slice(0, 10).concat(files.length > 10 ? [`+${files.length - 10} files`] : []));
}

let rgAvailable: boolean | undefined;
/** Whether ripgrep answers. Cached for the default binary; a test-supplied path is probed every time. */
async function rgWorks(context: ToolRunContext): Promise<boolean> {
	const binary = context.rgPath ?? "rg";
	if (!context.rgPath && rgAvailable !== undefined) return rgAvailable;
	const works = await new Promise<boolean>((done) => {
		const child = spawn(binary, ["--version"], { stdio: "ignore" });
		child.on("error", () => done(false));
		child.on("close", (code) => done(code === 0));
	});
	if (!context.rgPath) rgAvailable = works;
	return works;
}
