/**
 * `predict_next_message` for RPC hosts: Oh My Pi's composer prediction, asked for by the host.
 *
 * The TUI's `ComposerPredictionController` runs it after every turn and shows the result as ghost
 * text. A host has its own composer and its own switch, so it asks once a turn has completed and
 * shows the message itself. The prompt and the reply parsing are Oh My Pi's; this file only runs
 * them the way the controller does: an ephemeral side turn on the session's model and context (so it
 * reads the prompt cache), at the lowest effort where that keeps the cache, recorded in the
 * session's usage. The session's history is not changed.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import {
	COMPOSER_PREDICTION_MAX_TOKENS,
	COMPOSER_PREDICTION_SKIP_REPLY,
	COMPOSER_PREDICTION_USAGE_PURPOSE,
	composerPredictionCapFits,
	parseComposerPrediction,
	renderComposerPredictionPrompt,
} from "../session/composer-prediction";
import { isAdvisorCard } from "../session/queued-messages";

/** The reply Oh My Pi's prediction prompt asks for without a confident guess; its parser drops it. */
export const SKIP_REPLY = COMPOSER_PREDICTION_SKIP_REPLY;
/** A prediction that has not arrived by then is no longer worth paying for or showing. */
const DEADLINE_MS = 15_000;
type PredictionSession = Pick<
	AgentSession,
	| "model"
	| "thinkingLevel"
	| "messages"
	| "isStreaming"
	| "isCompacting"
	| "sessionManager"
	| "runEphemeralTurn"
	| "ephemeralMaxTokensPreservesRequest"
	| "subscribe"
>;

/** Events that make a prediction in flight obsolete, as the TUI controller cancels on them. */
const OBSOLETING_EVENTS: ReadonlySet<string> = new Set([
	"agent_start",
	"auto_compaction_start",
	"manual_compaction_start",
]);

/** The message the prediction answers: the last one that is not a silent advisor card. */
function anchor(session: PredictionSession): AgentMessage | undefined {
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (!isAdvisorCard(messages[i])) return messages[i];
	}
	return undefined;
}

/**
 * One prediction per RPC session at a time; a newer request replaces the one in flight, and a turn
 * or compaction that starts cancels it, so an obsolete request stops costing inference.
 */
export class RpcNextMessagePredictor {
	readonly #session: PredictionSession;
	readonly #deadlineMs: number;
	#abort: AbortController | undefined;

	constructor(session: PredictionSession, options: { deadlineMs?: number } = {}) {
		this.#session = session;
		this.#deadlineMs = options.deadlineMs ?? DEADLINE_MS;
		session.subscribe(event => {
			if (OBSOLETING_EVENTS.has(event.type)) this.cancel();
		});
	}

	/** Abort the prediction in flight; its request answers null. */
	cancel(): void {
		this.#abort?.abort();
		this.#abort = undefined;
	}

	/**
	 * The user's likely next message, or `null` when there is no confident guess, no model, a turn or
	 * compaction is running or starts, the conversation moved on, the deadline passed, or a newer
	 * request replaced this one. Rejects when the model request itself fails.
	 */
	async predict(): Promise<string | null> {
		this.cancel();
		const session = this.#session;
		if (!session.model || session.isStreaming || session.isCompacting) return null;
		const abort = new AbortController();
		this.#abort = abort;
		const deadline = AbortSignal.timeout(this.#deadlineMs);
		const lastMessage = anchor(session);
		// The journal id the usage ledger accepts, and the entry the side turn branched from.
		const owner = { sessionId: session.sessionManager.getSessionId(), parentId: session.sessionManager.getLeafId() };
		try {
			const { replyText } = await session.runEphemeralTurn({
				promptText: renderComposerPredictionPrompt(),
				maxTokens: composerPredictionCapFits(session) ? COMPOSER_PREDICTION_MAX_TOKENS : undefined,
				minimizeEffort: true,
				signal: AbortSignal.any([abort.signal, deadline]),
				// Each request the provider settled, as Oh My Pi's controller records it: paid for even when it
				// failed, was cancelled or is no longer wanted.
				onUsage: message => this.#recordUsage(owner, message),
			});
			if (abort.signal.aborted || anchor(session) !== lastMessage) return null;
			return parseComposerPrediction(replyText) ?? null;
		} catch (error) {
			if (abort.signal.aborted || deadline.aborted) return null;
			throw error;
		} finally {
			if (this.#abort === abort) this.#abort = undefined;
		}
	}

	#recordUsage(owner: { sessionId: string; parentId: string | null }, message: AssistantMessage): void {
		try {
			this.#session.sessionManager.appendModelUsage(
				{
					purpose: COMPOSER_PREDICTION_USAGE_PURPOSE,
					api: message.api,
					provider: message.provider,
					model: message.model,
					usage: message.usage,
					stopReason: message.stopReason,
					errorMessage: message.errorMessage,
					duration: message.duration,
					ttft: message.ttft,
				},
				owner,
			);
		} catch (error) {
			logger.debug("Failed to persist next-message prediction usage", { error: String(error) });
		}
	}
}
