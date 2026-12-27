/** Gives an Enter submission a plugin hook refused back to the composer. */
import { shiftAudioAtoms } from "../atoms";
import { PluginHookPromptDeniedError } from "../extensibility/portable-hooks/prompt-denied";
import type { SubmittedUserInput } from "../modes/types";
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
	const audios = input.audios ?? [];
	const richText = shiftAudioAtoms(input.richText ?? input.text, composer.pendingAudios.length, audios.length);
	composer.pendingAudios.push(...audios);
	composer.pendingAudioLinks.push(...audios.map(() => undefined));
	restoreDetachedDraft(composer, richText, input.images, input.imageLinks);
}
