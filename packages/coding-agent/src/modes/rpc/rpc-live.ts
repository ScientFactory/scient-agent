/**
 * GPT live voice sessions for RPC mode: binds a {@link LiveSessionController} to the
 * RPC AgentSession (so delegated work runs with the host's tools) and forwards its
 * callbacks as unsolicited `live_*` frames.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { toError } from "@oh-my-pi/pi-utils";
import { LiveSessionController, type LiveSessionControllerOptions } from "../../live/controller";
import { resolveLiveVoice } from "../../live/settings";
import type { AgentSession } from "../../session/agent-session";
import type { RpcLiveFrame } from "./rpc-types";
// scient(SA-LIVE-HOST-DELEGATION): begin - A host that owns its turns sends spoken requests itself.
import { hostLiveDelegate } from "../../scient/live-host-delegation";
// scient(SA-LIVE-HOST-DELEGATION): end

/** Minimum spacing between `live_levels` frames. */
export const RPC_LIVE_LEVELS_INTERVAL_MS = 100;

/** The controller surface the RPC bridge drives. */
// scient(SA-LIVE-HOST-DELEGATION): begin - A host that runs the delegated turn reports its progress and answer.
export type RpcLiveSession = Pick<LiveSessionController, "start" | "stop" | "toggleMute" | "muted" | "sdpAnswer"> &
	Partial<Pick<LiveSessionController, "reportHostWork">>;
// scient(SA-LIVE-HOST-DELEGATION): end

/** Builds the controller for one live session; tests substitute a fake. */
export type RpcLiveSessionFactory = (options: LiveSessionControllerOptions) => RpcLiveSession;

/** `live_start` / `live_connect` parameters. */
export interface RpcLiveStartOptions {
	voice?: string;
	instructions?: string;
	/** Caller-owned WebRTC offer (`live_connect`); the result then carries the SDP answer. */
	sdpOffer?: string;
	// scient(SA-LIVE-HOST-DELEGATION): begin - A host that owns its turns sends spoken requests itself.
	/** Send spoken requests to the host as `live_delegation` frames instead of starting turns. */
	hostDelegation?: boolean;
	// scient(SA-LIVE-HOST-DELEGATION): end
}

/** A started live session: the voice requested (absent: the account's), plus the SDP answer for an `sdpOffer` session. */
export interface RpcLiveStartResult {
	voice?: string;
	sdpAnswer?: string;
}

/** Visible assistant text: text blocks only, no thinking or tool calls. Shared with interactive mode. */
export function extractVisibleAssistantText(message: AssistantMessage): string {
	let text = "";
	for (const content of message.content) {
		if (content.type === "text") text += content.text;
	}
	return text.trim();
}

/** Owns at most one live session for an RPC server. */
export class RpcLiveBridge {
	readonly #session: AgentSession;
	readonly #output: (frame: RpcLiveFrame) => void;
	readonly #createSession: RpcLiveSessionFactory;
	readonly #levelsIntervalMs: number;

	/** Set from construction until the controller has fully stopped (connecting, active, closing). */
	#controller: RpcLiveSession | undefined;
	#closing: Promise<void> | undefined;
	#pendingLevels: { input: number; output: number } | undefined;
	#levelsTimer: NodeJS.Timeout | undefined;
	#lastLevelsAt = Number.NEGATIVE_INFINITY;

	constructor(
		session: AgentSession,
		output: (frame: RpcLiveFrame) => void,
		createSession: RpcLiveSessionFactory = options => new LiveSessionController(options),
		levelsIntervalMs = RPC_LIVE_LEVELS_INTERVAL_MS,
	) {
		this.#session = session;
		this.#output = output;
		this.#createSession = createSession;
		this.#levelsIntervalMs = levelsIntervalMs;
	}

	/** Whether a session is connecting, active, or closing. */
	get active(): boolean {
		return this.#controller !== undefined;
	}

	/** Connects a live session and resolves once it is recording (or, with `sdpOffer`, once the call is signaled). */
	async start(options: RpcLiveStartOptions = {}): Promise<RpcLiveStartResult> {
		if (this.#controller) throw new Error("A live session is already active");
		const voice = resolveLiveVoice(this.#session.settings, options.voice);
		let terminated = false;
		const controller = this.#createSession({
			session: this.#session,
			extractAssistantText: extractVisibleAssistantText,
			voice,
			instructions: options.instructions,
			sdpOffer: options.sdpOffer,
			// scient(SA-LIVE-HOST-DELEGATION): begin - A host that owns its turns sends spoken requests itself.
			...(options.hostDelegation ? { delegate: hostLiveDelegate(this.#output) } : {}),
			// scient(SA-LIVE-HOST-DELEGATION): end
			callbacks: {
				onPhase: phase => this.#output({ type: "live_phase", phase }),
				onLevels: (input, output) => {
					if (!terminated) this.#queueLevels(input, output);
				},
				onTranscript: transcript => {
					if (!transcript) return;
					this.#output({
						type: "live_transcript",
						role: transcript.role,
						turn: transcript.turn,
						text: transcript.text,
						final: transcript.final,
					});
				},
				onTerminal: error => {
					if (terminated) return;
					terminated = true;
					this.#flushLevels();
					this.#output(error ? { type: "live_end", error: error.message } : { type: "live_end" });
					this.#retire(controller);
				},
			},
		});
		this.#controller = controller;
		try {
			await controller.start();
		} catch (cause) {
			await this.#retire(controller);
			throw toError(cause);
		}
		if (options.sdpOffer === undefined) return { voice };
		const sdpAnswer = controller.sdpAnswer;
		if (sdpAnswer === undefined) {
			await this.#retire(controller);
			throw new Error("The live session stopped before its SDP answer was available");
		}
		return { voice, sdpAnswer };
	}

	/** Stops the active session; resolves once it has stopped. No-op without one. */
	async stop(): Promise<void> {
		const controller = this.#controller;
		if (!controller) return;
		await this.#retire(controller);
	}

	/** Sets (or toggles when omitted) microphone mute. */
	setMuted(muted?: boolean): { muted: boolean } {
		const controller = this.#controller;
		if (!controller || this.#closing) throw new Error("No live session is active");
		if (muted === undefined || muted !== controller.muted) controller.toggleMute();
		return { muted: controller.muted };
	}
	// scient(SA-LIVE-HOST-DELEGATION): begin - A host that runs the delegated turn reports its progress and answer.

	/** Passes the host's report of the delegated turn to the active session. */
	report(text: string, final: boolean): void {
		const controller = this.#controller;
		if (!controller || this.#closing) throw new Error("No live session is active");
		controller.reportHostWork?.(text, final);
	}
	// scient(SA-LIVE-HOST-DELEGATION): end

	/** Stops `controller` and releases the slot once it has fully stopped. Idempotent. */
	#retire(controller: RpcLiveSession): Promise<void> {
		if (this.#controller !== controller) return Promise.resolve();
		this.#closing ??= controller.stop().finally(() => {
			if (this.#controller !== controller) return;
			this.#controller = undefined;
			this.#closing = undefined;
			// Levels never follow `live_end`.
			clearTimeout(this.#levelsTimer);
			this.#levelsTimer = undefined;
			this.#pendingLevels = undefined;
		});
		return this.#closing;
	}

	#queueLevels(input: number, output: number): void {
		this.#pendingLevels = { input, output };
		if (this.#levelsTimer) return;
		const wait = this.#lastLevelsAt + this.#levelsIntervalMs - Date.now();
		if (wait <= 0) {
			this.#flushLevels();
			return;
		}
		this.#levelsTimer = setTimeout(() => {
			this.#levelsTimer = undefined;
			this.#flushLevels();
		}, wait);
	}

	#flushLevels(): void {
		if (this.#levelsTimer) {
			clearTimeout(this.#levelsTimer);
			this.#levelsTimer = undefined;
		}
		const levels = this.#pendingLevels;
		if (!levels) return;
		this.#pendingLevels = undefined;
		this.#lastLevelsAt = Date.now();
		this.#output({ type: "live_levels", input: levels.input, output: levels.output });
	}
}
