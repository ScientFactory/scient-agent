/**
 * Headless `/btw` turn lifecycle shared by the TUI controller and RPC mode:
 * record bookkeeping for a new topic or follow-up, and the ephemeral model turn.
 */
// scient(SA-AGENT-PLUGINS): begin - UserPromptSubmit judges every route text is submitted by.
import type { SubmissionJudgment } from "../scient/submissions";
// scient(SA-AGENT-PLUGINS): end
import type { ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { prompt, Snowflake } from "@oh-my-pi/pi-utils";
import btwUserPrompt from "../prompts/system/btw-user.md" with { type: "text" };
import btwSteerPrompt from "../prompts/steering/btw-steer.md" with { type: "text" };
import type { AgentSession } from "./agent-session";
import type { EphemeralTurnResult } from "./agent-session-types";
// scient(SA-AGENT-PLUGINS): begin - A question no hook let through never reaches a model, now or in a later turn.
import { type BtwHistoryRecord, type BtwHistoryTurn, getBtwLatestTurn, getBtwTurns } from "./btw-history";
// scient(SA-AGENT-PLUGINS): end

export interface BtwTurnStart {
	/** The record with the new turn appended, status `running`. */
	record: BtwHistoryRecord;
	/** Earlier turns of a follow-up's topic, replayed as context. */
	history?: readonly BtwHistoryTurn[];
	/** Provider lineage key; successful follow-ups share one, a failed turn starts a fresh one. */
	conversationKey: string;
}

/**
 * What a `/btw` turn may look at on its own: read-only tools, as many rounds as it needs (Esc cancels).
 * Listed, not derived from the `read` approval tier: `todo`, `memory_edit` and others change session state at
 * that tier.
 */
const BTW_READ_TOOLS = ["read", "grep", "glob", "find", "ast_grep", "lsp", "web_search"] as const;

/** The message that steers the main session with a topic's conversation (`formatBtwConversation`'s text). */
export function renderBtwSteerPrompt(conversation: string): string {
	return prompt.render(btwSteerPrompt, { conversation });
}

/** Start a new topic headed by `title` when given, or append a follow-up turn to `previous`. */
export function beginBtwTurn(
	question: string,
	leafId: string | null,
	previous?: BtwHistoryRecord,
	images?: ImageContent[],
	title?: string,
	// scient(SA-AGENT-PLUGINS): begin - A question no hook let through never reaches a model, now or in a later turn.
	/** Hooks have yet to judge the question: it is stored `withheld` until they let it through. */
	unjudged = false,
	// scient(SA-AGENT-PLUGINS): end
): BtwTurnStart {
	const now = Date.now();
	const turn: BtwHistoryTurn = {
		question,
		...(images?.length ? { images } : {}),
		answer: "",
		status: "running",
		// scient(SA-AGENT-PLUGINS): begin - A question no hook let through never reaches a model, now or in a later turn.
		...(unjudged && { withheld: true as const }),
		// scient(SA-AGENT-PLUGINS): end
		createdAt: now,
		updatedAt: now,
	};
	const record: BtwHistoryRecord = previous
		? { ...previous, followUps: [...(previous.followUps ?? []), turn] }
		: { ...turn, id: Snowflake.next(), leafId, ...(title ? { title } : {}) };
	const history = previous ? getBtwTurns(previous) : undefined;
	// A cancelled/failed transport may still be unwinding. Start a fresh
	// lineage after that boundary, while successful follow-ups share one.
	const transportEpoch = (history?.findLastIndex(item => item.status !== "complete") ?? -1) + 1;
	return { record, history, conversationKey: `btw:${record.id}:${transportEpoch}` };
}

// scient(SA-AGENT-PLUGINS): begin - A question no hook let through never reaches a model, now or in a later turn.
/** The record after `EphemeralTurnOptions.onSubmissionJudged`, or `undefined` when it already says so. */
export function judgedBtwTurn(record: BtwHistoryRecord, judged?: SubmissionJudgment): BtwHistoryRecord | undefined {
	const withheld = judged ? undefined : true;
	return getBtwLatestTurn(record).withheld === withheld ? undefined : patchLatestBtwTurn(record, { withheld });
}

// scient(SA-AGENT-PLUGINS): end
/** Patch the record's latest turn (the last follow-up, else the record itself). */
export function patchLatestBtwTurn(record: BtwHistoryRecord, patch: Partial<BtwHistoryTurn>): BtwHistoryRecord {
	const followUps = record.followUps;
	if (followUps?.length) {
		return { ...record, followUps: [...followUps.slice(0, -1), { ...followUps[followUps.length - 1]!, ...patch }] };
	}
	return { ...record, ...patch };
}

/** How a `/btw` turn's prompt flags render: the same for a question asked now and one replayed. */
interface BtwPromptFlags {
	/** Ask for steering prompts in an `<inject>` block (the `btw.inject` setting). */
	inject?: boolean;
	/**
	 * The topic answers messages sent while the main agent works (`steeringTarget: aside`): each answer first
	 * decides whether the message must reach the agent, in an `<inject>` block that steers it once closed.
	 */
	working?: boolean;
	/** Inside Tern, let the turn open blocks, tabs and files (the `btw.ternActions` setting). */
	ternActions?: boolean;
}

/** A `/btw` question as the side turn's prompt message: what a later turn replays ahead of its answer. */
export function btwPromptMessage(
	question: string,
	images: readonly ImageContent[] | undefined,
	flags: BtwPromptFlags,
	timestamp: number,
): Message {
	return {
		role: "user",
		content: [
			{
				type: "text",
				text: prompt.render(btwUserPrompt, {
					question,
					inject: flags.inject,
					working: flags.working,
					ternActions: flags.ternActions,
				}),
			},
			...(images ?? []),
		],
		attribution: "agent",
		timestamp,
	};
}

/** A topic's saved turns as messages, for turns with no record of how they ran: questions and visible answers only. */
export function btwHistoryMessages(
	model: Pick<Model, "api" | "provider" | "id">,
	turns: readonly BtwHistoryTurn[],
	flags: BtwPromptFlags,
): Message[] {
	const messages: Message[] = [];
	for (const turn of turns) {
		// scient(SA-AGENT-PLUGINS): begin - Never replay questions still awaiting approval or refused.
		if (turn.withheld) continue;
		// scient(SA-AGENT-PLUGINS): end
		messages.push(btwPromptMessage(turn.question, turn.images, flags, turn.createdAt));
		if (!turn.answer) continue;
		// Saved BTW history contains visible text, not provider-native reasoning
		// or replay signatures. These are context messages, not new billed turns.
		messages.push({
			role: "assistant",
			content: [{ type: "text", text: turn.answer }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: turn.updatedAt,
		});
	}
	return messages;
}

/**
 * Run one `/btw` question as an ephemeral turn; earlier turns of its topic are replayed as context.
 * Not `async`: returns the session's own promise so callers settle on the same tick as the turn.
 */
export function runBtwTurn(
	session: Pick<AgentSession, "model" | "runEphemeralTurn">,
	args: BtwPromptFlags & {
		question: string;
		/** Images attached to this question; earlier turns replay their own. */
		images?: ImageContent[];
		history?: readonly BtwHistoryTurn[];
		/**
		 * Earlier turns as they ran (prompt, tool rounds, reply; see `btwPromptMessage` and
		 * `EphemeralTurnResult.messages`): replayed instead of `history`'s saved text when given.
		 */
		replay?: readonly Message[];
		conversationKey: string;
		onTextDelta: (delta: string) => void;
		signal: AbortSignal;
		// scient(SA-AGENT-PLUGINS): begin - A question no hook let through never reaches a model, now or in a later turn.
		/** See `EphemeralTurnOptions.onSubmissionJudged`: the turn is `withheld` between the two calls. */
		onSubmissionJudged?: (judged?: SubmissionJudgment) => void;
		// scient(SA-AGENT-PLUGINS): end
	},
): Promise<EphemeralTurnResult> {
	const model = session.model;
	if (!model) throw new Error("No active model available for /btw.");
	const history = args.replay ? [...args.replay] : btwHistoryMessages(model, args.history ?? [], args);
	return session.runEphemeralTurn({
		promptText: prompt.render(btwUserPrompt, {
			question: args.question,
			inject: args.inject,
			working: args.working,
			ternActions: args.ternActions,
		}),
		// scient(SA-AGENT-PLUGINS): begin - Plugin hooks judge the question itself, not the prompt around it.
		submission: args.question,
		...(args.onSubmissionJudged && { onSubmissionJudged: args.onSubmissionJudged }),
		// scient(SA-AGENT-PLUGINS): end
		promptImages: args.images,
		history,
		conversationKey: args.conversationKey,
		// /btw answers are read in full and saved to history: keep the
		// repeated-line collapse, but not the 4 KiB cap meant for one-liners.
		replyMaxBytes: Number.POSITIVE_INFINITY,
		readTools: { names: BTW_READ_TOOLS, tern: args.ternActions ? "actions" : "look" },
		purpose: "btw",
		onTextDelta: args.onTextDelta,
		signal: args.signal,
	});
}
