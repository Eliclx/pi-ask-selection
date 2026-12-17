/** "alt+h" → "Alt+H", for hints that name a configured key. */
export function keyLabel(key: string): string {
	return key
		.split("+")
		.map((part) => (part === "alt" || part === "ctrl" || part === "shift" ? part[0].toUpperCase() + part.slice(1) : part.toUpperCase()))
		.join("+");
}
