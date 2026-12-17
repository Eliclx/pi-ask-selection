/**
 * Clipboard images and image normalisation, borrowed from pi.
 *
 * Pi reads the clipboard image itself for Alt+V (WSL through powershell.exe, macOS, X11, Wayland)
 * and normalises images before sending them (resize, PNG transcode). Neither helper is a public
 * export of the package, so they are loaded by file path — the same way the visual snapshot test
 * reaches pi's live Theme. If the path ever moves, image paste degrades to a clear message instead
 * of breaking the overlay.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface ClipboardImage {
	bytes: Uint8Array;
	mimeType: string;
}

interface PiClipboardImage {
	/** Pi accepts an options object; this extension never needs one, so the type leaves it out. */
	readClipboardImage: () => Promise<ClipboardImage | undefined>;
	extensionForImageMimeType?: (mimeType: string) => string | undefined;
}

/** What pi's `processImage` returns: `data` is base64, and `ok` is false when the image could not be converted. */
interface PiImageProcessResult {
	ok: boolean;
	data?: string;
	mimeType?: string;
	message?: string;
}

interface PiImageProcess {
	processImage: (bytes: Uint8Array, mimeType: string) => Promise<PiImageProcessResult>;
}

let clipboardModule: Promise<PiClipboardImage | undefined> | undefined;
let imageProcessModule: Promise<PiImageProcess | undefined> | undefined;

/** Import a module from inside pi's installation; undefined when it cannot be found. */
async function piModule<T>(relative: string): Promise<T | undefined> {
	try {
		const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
		return (await import(pathToFileURL(join(entry, "..", relative)).href)) as T;
	} catch {
		return undefined;
	}
}

function loadClipboardReader(): Promise<PiClipboardImage | undefined> {
	clipboardModule ??= piModule<PiClipboardImage>(join("utils", "clipboard-image.js"));
	return clipboardModule;
}

function loadImageProcessor(): Promise<PiImageProcess | undefined> {
	imageProcessModule ??= piModule<PiImageProcess>(join("utils", "image-process.js"));
	return imageProcessModule;
}

/** True when image paste can work on this machine (the reader can be loaded). */
export async function imagePasteAvailable(): Promise<boolean> {
	return (await loadClipboardReader()) !== undefined;
}

/**
 * Store the clipboard image as a temporary file and return its path, exactly like pi's own Alt+V.
 * Undefined when there is no image on the clipboard or the reader is unavailable.
 */
export async function pasteClipboardImage(): Promise<string | undefined> {
	const reader = await loadClipboardReader();
	if (!reader) return undefined;
	const image = await reader.readClipboardImage().catch(() => undefined);
	if (!image) return undefined;
	const extension = reader.extensionForImageMimeType?.(image.mimeType) ?? "png";
	const path = join(tmpdir(), `pi-clipboard-${randomUUID()}.${extension}`);
	writeFileSync(path, Buffer.from(image.bytes));
	return path;
}

export interface NormalizedImage {
	/** The image as base64, ready for an image content block. */
	data: string;
	mimeType: string;
}

/** Run pi's normalisation (resize, PNG transcode) when it succeeds; otherwise send the original as base64. */
export async function normalizeImage(bytes: Uint8Array, mimeType: string): Promise<NormalizedImage> {
	const original = { data: Buffer.from(bytes).toString("base64"), mimeType };
	const processor = await loadImageProcessor();
	if (!processor) return original;
	try {
		const result = await processor.processImage(bytes, mimeType);
		if (result?.ok && result.data) return { data: result.data, mimeType: result.mimeType ?? mimeType };
	} catch {
		// Fall through to the original: the provider may still accept it.
	}
	return original;
}
