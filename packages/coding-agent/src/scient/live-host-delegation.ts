/**
 * Live voice requests handed to the RPC host.
 *
 * A live session turns each spoken request into a turn of its own session. A host that owns its
 * turns (Scient Desktop) never asked for those turns, so it can't show, stop or queue them like
 * the user's. With `hostDelegation`, the session hands each request to the host instead, the host
 * sends it as the user's message, and the live session reads that turn's answer as before.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSessionEvent } from "../session/agent-session-events";

/** A spoken request for the host to send as the user's message. */
export interface RpcLiveDelegationFrame {
	type: "live_delegation";
	text: string;
}

/** Hands one delegated request to whoever runs the session's turns. */
export type LiveDelegate = (request: string) => void;

/** A delegate that sends each request to the RPC host as a `live_delegation` frame. */
export function hostLiveDelegate(output: (frame: RpcLiveDelegationFrame) => void): LiveDelegate {
	return text => output({ type: "live_delegation", text });
}

/** The text of a user message, whichever form its content takes. */
function userText(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	const { content } = message;
	if (typeof content === "string") return content;
	return content.map(part => (part.type === "text" ? part.text : "")).join("\n");
}

/**
 * Whether a prompt is the host's message for `request`: the request itself, or the request
 * followed by what the host appends on later lines (attachment paths). A different message that
 * merely contains the request does not count.
 */
function carries(text: string | undefined, request: string): boolean {
	const prompt = text?.trim();
	return prompt === request || prompt?.startsWith(`${request}\n`) === true;
}

/**
 * The requests handed to the host, in the order it runs them. Every host queues spoken requests
 * behind the conversation's running turn and runs them one at a time, oldest first, so each
 * request is matched to its own turn, or to the host's reports, in that order.
 *
 * In the conversation's own session, a request's progress and answer are held back until the turn
 * that carries it starts: a turn already running, or another request's, is not this request's.
 */
export class HostTurnGate {
	/** Requests handed to the host whose turn has not started or been reported finished, oldest first. */
	readonly #queued: { id: string; request: string }[] = [];
	/** The delegation whose turn runs in this session. */
	#current: string | undefined;
	/** The current turn ended: the next event belongs to whatever comes after it. */
	#ended = false;

	/** The host was asked to send `request` for delegation `id`, after the ones it already has. */
	expect(id: string, request: string): void {
		this.#queued.push({ id, request });
	}

	/** The delegation whose turn this session is running, if any. */
	get current(): string | undefined {
		return this.#current;
	}

	/** Whether `event` comes before the next awaited request's turn and must be ignored. */
	blocks(event: AgentSessionEvent): boolean {
		if (this.#ended) {
			this.#ended = false;
			this.#current = undefined;
		}
		if (event.type === "message_start") {
			// The oldest request the message carries; a request never sent ahead of it is dropped.
			const text = userText(event.message);
			const index = this.#queued.findIndex(entry => carries(text, entry.request));
			if (index >= 0) {
				this.#current = this.#queued[index]!.id;
				this.#queued.splice(0, index + 1);
				return false;
			}
		}
		if (this.#current !== undefined) {
			if (event.type === "agent_end") this.#ended = true;
			return false;
		}
		return this.#queued.length > 0;
	}

	/**
	 * The delegation a host's report of a turn it ran elsewhere belongs to: the oldest it has not
	 * reported finished. A `final` report finishes it.
	 */
	reported(final: boolean): string | undefined {
		const id = this.#queued[0]?.id;
		if (final) this.#queued.shift();
		return id;
	}
}
