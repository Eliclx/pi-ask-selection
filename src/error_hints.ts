/**
 * Plain words for the errors a side request can run into.
 *
 * Providers answer with their own wording — "Invalid image format", "image_url is not supported",
 * "context_length_exceeded" — which says what went wrong but not what to do. Each pattern below
 * adds one line: what it means here, and the key or setting that fixes it. The original message is
 * always shown as well; this only adds to it. Pure logic: a string in, a hint out.
 */

export interface ErrorHints {
	/** The key that picks another model inside the overlay, e.g. "Alt+M". */
	modelKey: string;
	/** The key that opens the thinking-level picker, e.g. "Alt+T". */
	thinkingKey: string;
}

/** The hint for an error message, or undefined when it is not one of the known kinds. */
export function errorHint(message: string, hints: ErrorHints): string | undefined {
	const text = message.toLowerCase();
	const has = (pattern: RegExp) => pattern.test(text);
	if (has(/image|vision|multimodal/) && has(/not support|unsupported|does not|invalid|not allowed|unable|cannot|could not|no image|media_type|content_type/)) {
		return `This model may not accept images. ${hints.modelKey} picks another model, or remove the image path from the question.`;
	}
	if (has(/context_length|context (length|window)|too long|too many tokens|maximum context|prompt is too long|exceeds the model/)) {
		return "The passage plus background is too long for this model. Tab picks a smaller subject; contextMessages in ask-selection.json shrinks the background.";
	}
	if (has(/\b429\b|rate limit|quota|too many requests|insufficient_quota/)) {
		return `Rate limit or quota. Wait a moment, or switch models with ${hints.modelKey}.`;
	}
	if (has(/\b40[13]\b|unauthorized|invalid api key|authentication|no credentials|not logged in/)) {
		return "Credentials: the provider rejected or is missing its API key. Check pi's /login or the provider's environment variable.";
	}
	if (has(/econnrefused|enotfound|etimedout|fetch failed|network|socket hang up|connection (error|refused)/)) {
		return "Network: the provider could not be reached. Check the connection or proxy.";
	}
	if (has(/\b(500|502|503|504|529)\b|overloaded|internal server error|service unavailable/)) {
		return "The provider is having trouble. Try again in a moment.";
	}
	if (has(/thinking|reasoning/) && has(/not support|unsupported|invalid|does not/)) {
		return `This model does not offer that thinking level. ${hints.thinkingKey} picks one it supports.`;
	}
	return undefined;
}
