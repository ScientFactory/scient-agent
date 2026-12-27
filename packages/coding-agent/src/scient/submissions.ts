/**
 * Text a person or host submits by a route other than the prompt: a goal, a `/tan`'s work, the focus of a
 * `/compact`, a spoken request. Such a route judges the text first (spec §7.3.5), before any model, tool or
 * session state holds it, and then passes the {@link SubmissionJudgment} on, so nothing judges it again.
 */
import type { RichTextPart } from "@oh-my-pi/pi-wire";

/** One submission every plugin `UserPromptSubmit` hook let through. */
export interface SubmissionJudgment {
	/** What was submitted, as its route received it. */
	readonly text: string;
	/** What the hooks added for the agent that receives it. */
	readonly context?: string;
}

/** The part of a session that judges a submission. */
export interface SubmissionJudge {
	readonly judgesSubmissions?: boolean;
	judgeSubmission?(
		text: string,
		options?: { richText?: readonly RichTextPart[]; signal?: AbortSignal },
	): Promise<SubmissionJudgment>;
}

const judges = new WeakMap<object, SubmissionJudge>();

/** Lets a built-in command that holds only a session's `sessionManager` find the session that judges for it. */
export function setSubmissionJudge(sessionManager: object, session: SubmissionJudge): void {
	judges.set(sessionManager, session);
}

export function submissionJudge(sessionManager: object): SubmissionJudge | undefined {
	return judges.get(sessionManager);
}

/**
 * Has `session`'s plugin hooks judge `text`; undefined without such hooks, or without text.
 * @throws {PluginHookPromptDeniedError} when a hook refuses it.
 */
export function judgeSubmission(
	session: SubmissionJudge | undefined,
	text: string | undefined,
	options?: { richText?: readonly RichTextPart[]; signal?: AbortSignal },
): Promise<SubmissionJudgment> | undefined {
	return text?.trim() && session?.judgesSubmissions ? session.judgeSubmission?.(text, options) : undefined;
}

/** `text` for a model that reads it as instructions, after the context the hooks added. */
export function withJudgmentContext<T extends string | undefined>(
	text: T,
	judged: SubmissionJudgment | undefined,
): T | string {
	return judged?.context && text !== undefined ? `${judged.context}\n\n${text}` : text;
}
