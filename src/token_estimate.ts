/**
 * content=" Rough token counts for what a request carries.
 *
 * The "sent:" line shows these so the user can judge a request before pressing Enter and calibrate
 * `contextMessages`. A real count needs the provider's tokenizer; this is the usual characters-per-token
 * estimate, with CJK and other wide scripts counted per character because that is what tokenizers do.
 * Pure logic, no dependencies.
 */

/** Roughly 4 characters per token for Latin text; about one token per character for wide scripts. */
const WIDE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/gu;

export function estimateTokens(text: string): number {
	if (!text) return 0;
	const wide = text.match(WIDE_SCRIPT)?.length ?? 0;
	return Math.max(1, Math.ceil((text.length - wide) / 4 + wide));
}

/** "~1.2k" from 1,234; small counts stay exact ("~340"). Never longer than 6 characters. */
export function formatTokens(count: number): string {
	if (count < 1000) return `~${count}`;
	if (count < 10_000) return `~${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	if (count < 1_000_000) return `~${Math.round(count / 1000)}k`;
	return `~${Math.round(count / 1_000_000)}M`;
}

/** The bracketed suffix for the "sent:" line; empty when there is nothing to count. */
export function tokenSuffix(count: number): string {
	return count > 0 ? ` (${formatTokens(count)} tokens)` : "";
}
