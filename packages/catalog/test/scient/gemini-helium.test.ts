import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts, requireSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";

const MIN_TO_XHIGH = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
const LOW_TO_XHIGH = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
// Gemini API list price, which the plan rows mirror through `pricing-peer`.
const HELIUM_LIST_PRICE = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };

describe("Gemini Helium on the Antigravity CLI", () => {
	// agy 1.6.1 answers `session/set_config_option` thought_level=minimal for
	// gemini-helium with -32602, so offering it would fail the turn.
	it("offers only the thought levels agy accepts, whatever the Gemini API ladder says", () => {
		const model = buildModel({
			id: "gemini-helium",
			name: "Gemini Helium",
			api: "antigravity-acp",
			provider: "antigravity-cli",
			baseUrl: "https://antigravity.google",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 262_144,
		});
		expect(getSupportedEfforts(model)).toEqual(LOW_TO_XHIGH);
		expect(model.thinking?.defaultLevel).toBe(Effort.High);
		expect(() => requireSupportedEffort(model, Effort.Minimal)).toThrow();
	});

	it("bundles the row with agy's limits and the Gemini API list price", () => {
		const model = getBundledModel("antigravity-cli", "gemini-helium");
		expect(model.api).toBe("antigravity-acp");
		expect(getSupportedEfforts(model)).toEqual(LOW_TO_XHIGH);
		expect(model.thinking?.defaultLevel).toBe(Effort.High);
		expect(model.input).toEqual(["text", "image"]);
		expect([model.contextWindow, model.maxTokens]).toEqual([1_048_576, 262_144]);
		expect(model.cost).toEqual(HELIUM_LIST_PRICE);
	});
});

describe("Gemini Helium on every host", () => {
	// Gemini 4 lineage rules (google-level thinking, thought signatures, folding)
	// key on the revision; stats groups by family.
	it.each(["google", "google-ai-ultra", "antigravity-cli"] as const)(
		"%s classifies it as Gemini 4 Helium and allows tools",
		provider => {
			const model = getBundledModel(provider, "gemini-helium");
			expect(model.identity).toEqual({ class: "gemini", family: "helium", revision: "4.0.0" });
			// A missing flag means tools are allowed; only `false` withholds them.
			expect(model.supportsTools).not.toBe(false);
		},
	);
});

describe("Gemini Helium on Google", () => {
	it("is Google AI Ultra's default model, with the plan's minimal-to-xhigh ladder", () => {
		expect(DEFAULT_MODEL_PER_PROVIDER["google-ai-ultra"]).toBe("gemini-helium");
		const model = getBundledModel("google-ai-ultra", "gemini-helium");
		expect(model.api).toBe("google-interactions");
		expect(getSupportedEfforts(model)).toEqual(MIN_TO_XHIGH);
		expect(model.thinking?.defaultLevel).toBe(Effort.High);
		expect(model.input).toEqual(["text", "image", "audio", "video"]);
		expect([model.contextWindow, model.maxTokens]).toEqual([1_048_576, 65_536]);
		expect(model.cost).toEqual(HELIUM_LIST_PRICE);
	});

	it("is on the Gemini API with its list price and the Gemini 4 long-decode cap", () => {
		const model = getBundledModel("google", "gemini-helium");
		expect(model.api).toBe("google-generative-ai");
		expect(model.thinking?.mode).toBe("google-level");
		expect(getSupportedEfforts(model)).toEqual(MIN_TO_XHIGH);
		expect(model.thinking?.defaultLevel).toBe(Effort.High);
		expect(model.input).toEqual(["text", "image", "audio", "video"]);
		expect([model.contextWindow, model.maxTokens]).toEqual([1_048_576, 262_144]);
		expect(model.cost).toEqual(HELIUM_LIST_PRICE);
	});
});
