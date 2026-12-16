/**
 * Thinking levels for the explanation model.
 *
 * Different models support different tiers — some have no reasoning at all, some lack `xhigh`/`max` —
 * so the picker's list is derived from the *current* model rather than hard-coded, and re-derived
 * whenever the model changes. pi already owns the per-model knowledge (`getSupportedThinkingLevels` /
 * `clampThinkingLevel`, the same helpers pi's own settings selector uses); this module only shapes it
 * for the overlay and never re-implements the mapping.
 *
 * Pure logic; the only dependency is pi-ai's public `models` entry point.
 */
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { Model } from "@earendil-works/pi-ai";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";

/** What the picker stores and what the config file persists. */
export type ThinkingChoice = "default" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ThinkingOption {
	/** What the picker stores and filters on. Equals the label, because pi's SelectList filters on `value`. */
	value: string;
	label: string;
	/** pi's own per-level colour, so the picker matches pi's settings screen. `default` is muted. */
	color: ThemeColor;
}

/** The picker's value for the provider default (the one entry whose value is not the tier's own name). */
const DEFAULT_VALUE = "provider default";

/** Turn a picker value back into a persisted choice. Unknown values fall back to the provider default. */
export function thinkingChoiceFromValue(value: string): ThinkingChoice {
	return isThinkingChoice(value) ? value : "default";
}

const LEVEL_COLORS: Record<Exclude<ThinkingChoice, "default">, ThemeColor> = {
	off: "thinkingOff",
	minimal: "thinkingMinimal",
	low: "thinkingLow",
	medium: "thinkingMedium",
	high: "thinkingHigh",
	xhigh: "thinkingXhigh",
	max: "thinkingMax",
};

/**
 * The choices to offer for `model`, in pi's order: the provider default first, then exactly the levels
 * this model supports. A model without reasoning yields only `default` and `off`.
 */
export function thinkingOptions(model: Pick<Model<never>, "reasoning" | "thinkingLevelMap">): ThinkingOption[] {
	const supported = model.reasoning ? getSupportedThinkingLevels(model as Model<never>) : ["off"];
	const options: ThinkingOption[] = [{ value: DEFAULT_VALUE, label: DEFAULT_VALUE, color: "muted" }];
	for (const level of supported) {
		const tier = level as Exclude<ThinkingChoice, "default">;
		options.push({ value: tier, label: tier, color: LEVEL_COLORS[tier] });
	}
	return options;
}

/**
 * Turn a stored choice into the `reasoning` argument for a request, made safe for `model`.
 *
 * - `default` and `off` both send no reasoning (pi does the same for `off`); they differ only in intent.
 * - A level this model does not support is clamped to the nearest supported one, so a saved `xhigh`
 *   survives a switch to a model without it instead of failing the request.
 */
export function reasoningFor(
	model: Pick<Model<never>, "reasoning" | "thinkingLevelMap">,
	choice: ThinkingChoice | undefined,
): Exclude<ThinkingChoice, "default" | "off"> | undefined {
	if (!choice || choice === "default" || choice === "off") return undefined;
	const clamped = clampThinkingLevel(model as Model<never>, choice);
	return clamped === "off" ? undefined : clamped;
}

/** The tier to show in the title, or "" when the provider default is in effect. */
export function thinkingLabel(choice: ThinkingChoice | undefined): string {
	return choice && choice !== "default" ? choice : "";
}

export function isThinkingChoice(value: unknown): value is ThinkingChoice {
	return typeof value === "string" && (value === "default" || value in LEVEL_COLORS);
}

/**
 * The next choice when cycling (pi's shift+tab). Cycles through exactly the offered options, wrapping
 * around, so the list it moves through is the list the picker shows for this model.
 */
export function nextThinkingChoice(
	model: Pick<Model<never>, "reasoning" | "thinkingLevelMap">,
	current: ThinkingChoice | undefined,
): ThinkingChoice {
	const options = thinkingOptions(model);
	const index = options.findIndex((option) => thinkingChoiceFromValue(option.value) === (current ?? "default"));
	return thinkingChoiceFromValue(options[(index + 1 + options.length) % options.length].value);
}
