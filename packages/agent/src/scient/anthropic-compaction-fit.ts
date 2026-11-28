import type { Context, Model } from "@oh-my-pi/pi-ai";
import { countContextOverrun } from "../output-budget";
import { Tokenizer } from "../tokenizer";

export function assertAnthropicCompactionFits(model: Model, context: Context, instructions: string): void {
	const overrun = countContextOverrun(
		{ ...context, systemPrompt: [...(context.systemPrompt ?? []), instructions] },
		model,
		new Tokenizer(model),
	);
	if (overrun !== undefined) {
		throw new Error(
			`Anthropic compaction prompt is too long: at least ${overrun} input tokens leave no room in the ${model.contextWindow}-token window`,
		);
	}
}
