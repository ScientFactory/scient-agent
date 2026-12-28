/** Restores a composer draft with all its attachments: replacing image slots starts a new draft, which empties the audio slots. */
import { batch } from "@oh-my-pi/pi-tui/reactive";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import type { RichText } from "@oh-my-pi/pi-wire";
import type { Composer } from "../ui/composer/composer";

export interface DraftAttachments {
	images?: Composer["pendingImages"] | readonly ImageContent[];
	imageLinks?: readonly (string | undefined)[];
	audios?: readonly AudioContent[];
	audioLinks?: readonly (string | undefined)[];
}

/** Replaces the draft and every attachment slot in one step, so no marker in `rich` outlives its slot. */
export function replaceDraft(composer: Composer, rich: RichText, attachments: DraftAttachments): void {
	const { images = [], imageLinks, audios = [], audioLinks } = attachments;
	// Taken first: the arrays may be the composer's own.
	const slots = audios.map((audio, i) => ({ audio, link: audioLinks?.[i] }));
	batch(() => {
		composer.setRichText(rich, images, imageLinks);
		composer.pendingAudios.push(...slots.map(slot => slot.audio));
		composer.pendingAudioLinks.push(...slots.map(slot => slot.link));
	});
}
