/**
 * Image attachments inside a question, done the way pi's own editor does it: Alt+V stores the
 * clipboard image as a temporary file and inserts its path into the text. On submit every token
 * that points at an existing image file becomes an image block; the rest of the text stays as is.
 * Pure logic, no pi runtime.
 */
import { statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const LEADING_PUNCTUATION = new Set("\"'(<[{".split(""));
const TRAILING_PUNCTUATION = new Set(">\"')\\]},.;:!?".split(""));

function stripPunctuation(token: string): string {
	let start = 0;
	let end = token.length;
	while (start < end && LEADING_PUNCTUATION.has(token[start])) start++;
	while (end > start && TRAILING_PUNCTUATION.has(token[end - 1])) end--;
	return token.slice(start, end);
}

/** The existing image file a token refers to and the token without its punctuation, or undefined when it is just a word. */
function imageToken(token: string, cwd: string): { path: string; bare: string } | undefined {
	const bare = stripPunctuation(token);
	if (!bare || !IMAGE_EXTENSIONS.has(extname(bare).toLowerCase())) return undefined;
	const path = isAbsolute(bare) ? bare : resolve(cwd, bare);
	try {
		return statSync(path).isFile() ? { path, bare } : undefined;
	} catch {
		return undefined;
	}
}

/** Collapse the gaps left by removed tokens and reattach stray punctuation. */
function tidy(text: string): string {
	return text.replace(/[ \t]{2,}/g, " ").replace(/\s+([?,.;!])/g, "$1").trim();
}

export interface ParsedQuestion {
	/** The question with image paths removed and the spacing tidied. */
	text: string;
	/** Absolute paths of the image files the question referred to, in order of appearance. */
	images: string[];
}

/** Split a question into its text and the image files it points at. Whitespace tokens are kept so the text keeps its shape. */
export function extractImagePaths(text: string, cwd: string): ParsedQuestion {
	const images: string[] = [];
	const kept = text.split(/(\s+)/).map((token) => {
		const image = imageToken(token, cwd);
		if (!image) return token;
		if (!images.includes(image.path)) images.push(image.path);
		// Only the path goes; punctuation around it ("see this.png?") stays with the sentence.
		return token.replace(image.bare, "");
	});
	return { text: tidy(kept.join("")), images };
}

/** The question as the transcript shows it: image paths become a short marker. */
export function displayQuestion(text: string, cwd: string): string {
	const marked = text.split(/(\s+)/).map((token) => {
		const image = imageToken(token, cwd);
		return image ? token.replace(image.bare, "[image]") : token;
	});
	return tidy(marked.join(""));
}
