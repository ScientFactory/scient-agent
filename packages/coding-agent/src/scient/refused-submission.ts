/** What happens to a submission a plugin hook refused: the person gets it back, and nothing sends it again. */
import { PluginHookPromptDeniedError } from "../extensibility/portable-hooks/prompt-denied";
import type { InteractiveModeContext, SubmittedUserInput } from "../modes/types";
import { restoreDetachedDraft } from "../slash-commands/helpers/draft";
import type { Composer } from "../ui/composer/composer";

/**
 * Returns `input` to the draft, ahead of anything typed since, if `error` is a hook's refusal: the
 * submission left the composer when Enter was pressed and reached no transcript. A submission with
 * follow-ups is not handled here: the session hands the whole batch back itself.
 */
export function restoreRefusedSubmission(
	composer: Composer | undefined,
	input: Pick<SubmittedUserInput, "text" | "richText" | "images" | "imageLinks" | "audios" | "followUps">,
	error: unknown,
): void {
	if (!composer || !(error instanceof PluginHookPromptDeniedError) || input.followUps?.length) return;
	restoreDetachedDraft(composer, input.richText ?? input.text, input.images, input.imageLinks, input.audios);
}

/** Pauses `/loop` when a hook refused its prompt, which every iteration would otherwise submit again. */
export function pauseRefusedLoop(
	loop: Partial<Pick<InteractiveModeContext, "loopPrompt" | "pauseLoop">>,
	text: string,
	error: unknown,
): void {
	if (error instanceof PluginHookPromptDeniedError && loop.loopPrompt === text) loop.pauseLoop?.();
}
