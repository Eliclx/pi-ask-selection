/**
 * Fenced code blocks of a Markdown answer, for carrying code back into the main editor without the
 * prose around it. Pure logic: the answer text in, the blocks out, in order.
 */

export interface CodeBlock {
	/** The word after the opening fence, when any ("ts", "bash"). */
	language?: string;
	/** The lines between the fences, without the fences themselves. */
	code: string;
}

/**
 * The fenced blocks of `markdown`: ``` or ~~~ fences, three or more of the same character, closed by
 * a fence of the same character at least as long. Indented blocks are not recognised: an answer's
 * indentation is as likely to be a list as code.
 */
export function codeBlocks(markdown: string): CodeBlock[] {
	const blocks: CodeBlock[] = [];
	const lines = markdown.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const opening = /^\s{0,3}(`{3,}|~{3,})\s*(.*)$/.exec(lines[i]);
		if (!opening) continue;
		const fence = opening[1][0];
		const length = opening[1].length;
		const language = opening[2].trim() || undefined;
		const body: string[] = [];
		let closed = false;
		for (let j = i + 1; j < lines.length; j++) {
			const closing = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]);
			if (closing && closing[1][0] === fence && closing[1].length >= length) {
				closed = true;
				i = j;
				break;
			}
			body.push(lines[j]);
		}
		// An unclosed fence runs to the end of the answer; what is inside is still the code.
		if (closed || body.length > 0) blocks.push({ ...(language ? { language } : {}), code: body.join("\n").replace(/\n+$/, "") });
	}
	return blocks;
}

/** The code of every block, one after another with a blank line between them. */
export function joinCode(blocks: readonly CodeBlock[]): string {
	return blocks.map((block) => block.code).join("\n\n");
}
