import { expect, mock, test } from "bun:test";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	compact,
	type CompactionPreparation,
	DEFAULT_COMPACTION_SETTINGS,
	NativeCompactionError,
	requestAnthropicNativeCompaction,
} from "../../src/compaction";

const model: Model<"anthropic-messages"> = buildModel({
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 16_384,
	maxTokens: 4096,
});

const longHistory = "A line returned by a tool from the imported conversation.\n".repeat(4096);

test("rejects oversized provider-transformed history through native compaction fallback handling", async () => {
	const imported = { role: "user", content: "Imported history", timestamp: 1 } as const;
	const preparation: CompactionPreparation = {
		firstKeptEntryId: "tail",
		messagesToSummarize: [imported],
		turnPrefixMessages: [],
		recentMessages: [{ role: "user", content: "Continue", timestamp: 2 }],
		isSplitTurn: false,
		tokensBefore: 52_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS },
	};
	const completeImpl = mock(async () => {
		throw new Error("An oversized request must never reach the transport.");
	});
	let reason: unknown;
	try {
		await compact(preparation, model, "test-key", undefined, undefined, {
			completeImpl,
			buildProviderContext: async () => ({ messages: [{ ...imported, content: longHistory }] }),
		});
	} catch (error) {
		reason = error;
	}
	expect(reason).toBeInstanceOf(NativeCompactionError);
	const { cause } = reason as NativeCompactionError;
	expect(AIError.is(AIError.classify(cause, model.api), AIError.Flag.ContextOverflow)).toBe(true);
	expect(completeImpl).not.toHaveBeenCalled();
});

test("includes separate compaction instructions in the fit check", async () => {
	const context: Context = { messages: [{ role: "user", content: "Small history", timestamp: 1 }] };
	const completeImpl = mock(async () => {
		throw new Error("An oversized request must never reach the transport.");
	});
	await expect(
		requestAnthropicNativeCompaction(
			model,
			"test-key",
			{ context, instructions: longHistory, maxTokens: 1024 },
			undefined,
			{ completeImpl, telemetry: undefined },
		),
	).rejects.toThrow("Anthropic compaction prompt is too long");
	expect(completeImpl).not.toHaveBeenCalled();
});
