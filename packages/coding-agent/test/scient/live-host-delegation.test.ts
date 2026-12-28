import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "../../src/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "../../src/live/controller";
import type { LiveServerEvent } from "../../src/live/protocol";
import * as liveTransport from "../../src/live/transport";
import type { LiveTransportOptions } from "../../src/live/transport";
import { RpcLiveBridge, type RpcLiveSession } from "../../src/modes/rpc/rpc-live";
import type { RpcLiveFrame } from "../../src/modes/rpc/rpc-types";
import type { SubmissionJudgment } from "../../src/scient/submissions";
import type { AgentSession } from "../../src/session/agent-session";
import { settle, standInJudge } from "./helpers/hook-session";

afterEach(() => {
	vi.restoreAllMocks();
});

const delegationCreated = (id: string, text: string): LiveServerEvent => ({
	type: "delegation.created",
	item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text }] },
});

/** A controller on a stand-in transport, returning the transport's event callback. */
async function startController(options: Partial<LiveSessionControllerOptions>, busy = false, sessionParts = {}) {
	let onEvent: ((event: LiveServerEvent) => void) | undefined;
	let onSessionEvent: ((event: unknown) => void) | undefined;
	const sentToModel: unknown[] = [];
	const transportSpy = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
		mockImplementation(implementation: (options: LiveTransportOptions) => object): void;
	};
	transportSpy.mockImplementation(function (transportOptions: LiveTransportOptions) {
		onEvent = transportOptions.callbacks.onEvent;
		return {
			connect: async () => {},
			setMuted: async () => {},
			send: async (message: unknown) => {
				sentToModel.push(message);
			},
			close: async () => {},
			sdpAnswer: "v=0 answer",
		};
	});
	const sentToSession: string[] = [];
	const session = {
		modelRegistry: { authStorage: { credentials: { hasOAuth: () => true } } },
		settings: Settings.isolated({}),
		sessionId: "s1",
		messages: [],
		isStreaming: busy,
		sessionManager: { appendCustomEntry: () => "" },
		subscribe: (listener: (event: unknown) => void) => {
			onSessionEvent = listener;
			return () => {};
		},
		sendCustomMessage: async (message: { content: string }) => {
			sentToSession.push(message.content);
		},
		...sessionParts,
	} as unknown as LiveSessionControllerOptions["session"];
	const controller = new LiveSessionController({
		session,
		extractAssistantText: (message: { content: Array<{ type: string; text?: string }> }) =>
			message.content.map(part => part.text ?? "").join(""),
		sdpOffer: "v=0 offer",
		callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: () => {} },
		...options,
	});
	await controller.start();
	return {
		controller,
		emit: (event: LiveServerEvent) => onEvent!(event),
		emitSession: (event: unknown) => onSessionEvent!(event),
		sentToModel,
		sentToSession,
		session: session as unknown as { settings: Settings; model?: { provider: string } },
	};
}

describe("a spoken request plugin hooks judge", () => {
	it("tells the voice why it was refused and never gives the agent its text", async () => {
		const judge = { ...standInJudge(), addJudgmentContext: async () => {} };
		const { controller, emit, sentToModel, sentToSession } = await startController({}, false, judge);
		emit(delegationCreated("d1", "start the SECRET-PLAN"));
		await settle();
		expect(sentToSession).toEqual([]);
		expect(JSON.stringify(sentToModel)).toContain("Keep plans out.");
		expect(controller.phase).not.toBe("working");
		emit(delegationCreated("d2", "list the files"));
		await settle();
		expect(judge.seen).toEqual(["start the SECRET-PLAN", "list the files"]);
		expect(sentToSession).toEqual(["list the files"]);
		await controller.stop();
	});

	it("gives the agent the hooks' context before an allowed one", async () => {
		const order: string[] = [];
		const { controller, emit, sentToSession } = await startController({}, false, {
			...standInJudge(),
			addJudgmentContext: async (judged: SubmissionJudgment) => {
				order.push(`${judged.context} before ${sentToSession.length} requests`);
			},
		});
		emit(delegationCreated("d1", "list the files"));
		await settle();
		expect(order).toEqual(["Mind the budget. before 0 requests"]);
		expect(sentToSession).toEqual(["list the files"]);
		await controller.stop();
	});
});

describe("live host delegation", () => {
	it("hands a spoken request to the delegate instead of starting a turn", async () => {
		const delegated: string[] = [];
		const { controller, emit, sentToSession } = await startController({
			delegate: request => delegated.push(request),
		});
		emit(delegationCreated("d1", "list the files"));
		expect(delegated).toEqual(["list the files"]);
		expect(sentToSession).toEqual([]);
		expect(controller.phase).toBe("working");
		await controller.stop();
	});

	it("still refuses a disallowed provider while it waits for the host's turn", async () => {
		const ended: Array<Error | undefined> = [];
		const { controller, emit, emitSession, session } = await startController({
			delegate: () => {},
			callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: e => ended.push(e) },
		});
		emit(delegationCreated("d1", "list the files"));
		// Offline, live audio may only use openai-codex; switching away while the request waits must not slip by.
		session.settings = Settings.isolated({ "models.offline": true });
		session.model = { provider: "anthropic" };
		emitSession({ type: "model_changed" });
		expect(ended).toHaveLength(1);
		expect(ended[0]?.message).toContain("openai-codex");
		await controller.stop();
	});

	it("speaks only the answer of the turn that carries a queued request", async () => {
		const { controller, emit, emitSession, sentToModel } = await startController({ delegate: () => {} });
		const answer = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
		emit(delegationCreated("d1", "list the files"));
		// A turn that was already running ends first: its answer is not this request's.
		emitSession({ type: "agent_end", messages: [answer("earlier answer")] });
		// A queued message that merely contains the request is another turn too.
		emitSession({ type: "message_start", message: { role: "user", content: "list the files and their sizes" } });
		emitSession({ type: "agent_end", messages: [answer("sizes answer")] });
		emitSession({
			type: "message_start",
			message: { role: "user", content: "list the files\n\nAttached files:\n/tmp/a.txt" },
		});
		emitSession({ type: "agent_end", messages: [answer("a.txt and b.txt")] });
		await Bun.sleep(0);
		const spoken = JSON.stringify(sentToModel);
		expect(spoken).not.toContain("earlier answer");
		expect(spoken).not.toContain("sizes answer");
		expect(spoken).toContain("a.txt and b.txt");
		await controller.stop();
	});

	it("answers a request the host queued behind a running turn with that request's own turn", async () => {
		const { controller, emit, emitSession, sentToModel } = await startController({ delegate: () => {} }, true);
		const reply = (text: string, stopReason: string) => ({
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason,
		});
		emit(delegationCreated("d1", "list the files"));
		emitSession({ type: "message_start", message: { role: "user", content: "list the files" } });
		emitSession({ type: "message_start", message: reply("", "toolUse") });
		emitSession({ type: "message_end", message: reply("Looking at the folder", "toolUse") });
		emitSession({ type: "message_start", message: reply("", "stop") });
		emitSession({ type: "message_end", message: reply("a.txt and b.txt", "stop") });
		emitSession({ type: "agent_end", messages: [] });
		await Bun.sleep(0);
		const sent = (text: string) =>
			sentToModel.map(message => JSON.stringify(message)).filter(json => json.includes(text));
		// The turn's progress is commentary; only its last answer is the request's reply.
		expect(sent("Looking at the folder")).toEqual([expect.stringContaining('"channel":"commentary"')]);
		expect(sent("a.txt and b.txt")).toEqual([expect.not.stringContaining('"channel"')]);
		await controller.stop();
	});

	it("speaks the host's report of a turn it ran elsewhere, and only during a delegation", async () => {
		const { controller, emit, sentToModel } = await startController({ delegate: () => {} });
		controller.reportHostWork("nothing is delegated yet", true);
		expect(sentToModel).toEqual([]);
		emit(delegationCreated("d1", "run the analysis"));
		controller.reportHostWork("Loading the cohort", false);
		controller.reportHostWork("The hazard ratio is 1.4", true);
		controller.reportHostWork("a late report", false);
		await Bun.sleep(0);
		const spoken = JSON.stringify(sentToModel);
		expect(spoken).toContain('"channel":"commentary"');
		expect(spoken).toContain("Loading the cohort");
		expect(spoken).toContain("The hazard ratio is 1.4");
		expect(spoken).not.toContain("a late report");
		expect(controller.phase).not.toBe("working");
		await controller.stop();
	});

	/** The texts sent to the voice model for `delegationId`, each with its channel (`final` when none). */
	function toDelegation(sentToModel: unknown[], delegationId: string): string[] {
		return sentToModel.flatMap(message => {
			const json = JSON.stringify(message);
			if (!json.includes(`"${delegationId}"`)) return [];
			const channel = /"channel":"(\w+)"/.exec(json)?.[1] ?? "final";
			const text = /(Loading [^"\\]*|answer [ABC]|The task was cancelled\.|[AB] progress)/.exec(json)?.[1];
			return text ? [`${channel}: ${text}`] : [];
		});
	}

	it("answers overlapping requests the host ran elsewhere in the order it reports them", async () => {
		const { controller, emit, sentToModel } = await startController({ delegate: () => {} });
		emit(delegationCreated("dA", "request A"));
		emit(delegationCreated("dB", "request B"));
		// The host runs A, then B, and reports each run in turn.
		controller.reportHostWork("A progress", false);
		controller.reportHostWork("answer A", true);
		controller.reportHostWork("B progress", false);
		controller.reportHostWork("answer B", true);
		await Bun.sleep(0);
		expect(toDelegation(sentToModel, "dA")).toEqual(["commentary: A progress", "final: answer A"]);
		expect(toDelegation(sentToModel, "dB")).toEqual(["commentary: B progress", "final: answer B"]);
		expect(controller.phase).not.toBe("working");
		await controller.stop();
	});

	it("keeps an empty report from moving the host's answers onto the next request", async () => {
		const { controller, emit, sentToModel } = await startController({ delegate: () => {} });
		emit(delegationCreated("dA", "request A"));
		emit(delegationCreated("dB", "request B"));
		controller.reportHostWork("  \n ", true);
		controller.reportHostWork("answer A", true);
		controller.reportHostWork("answer B", true);
		await Bun.sleep(0);
		expect(toDelegation(sentToModel, "dA")).toEqual(["final: answer A"]);
		expect(toDelegation(sentToModel, "dB")).toEqual(["final: answer B"]);
		await controller.stop();
	});

	it("keeps a cancelled request's report from answering the next one", async () => {
		const { controller, emit, sentToModel } = await startController({ delegate: () => {} });
		emit(delegationCreated("dA", "request A"));
		emit(delegationCreated("dB", "request B"));
		controller.reportHostWork("The task was cancelled.", true);
		await Bun.sleep(0);
		// B still waits for its own run.
		expect(controller.phase).toBe("working");
		controller.reportHostWork("answer B", true);
		await Bun.sleep(0);
		expect(toDelegation(sentToModel, "dA")).toEqual(["final: The task was cancelled."]);
		expect(toDelegation(sentToModel, "dB")).toEqual(["final: answer B"]);
		await controller.stop();
	});

	it("answers each overlapping request in the same session from its own turn", async () => {
		const { controller, emit, emitSession, sentToModel } = await startController({ delegate: () => {} });
		const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
		emit(delegationCreated("dA", "request A"));
		emitSession({ type: "agent_start" });
		emitSession({ type: "message_start", message: { role: "user", content: "request A" } });
		// B is spoken while A's turn runs; the host queues it behind A.
		emit(delegationCreated("dB", "request B"));
		emitSession({ type: "message_start", message: reply("") });
		emitSession({ type: "message_end", message: reply("answer A") });
		emitSession({ type: "agent_end", messages: [reply("answer A")] });
		emitSession({ type: "agent_start" });
		emitSession({ type: "message_start", message: { role: "user", content: "request B" } });
		emitSession({ type: "message_start", message: reply("") });
		emitSession({ type: "message_end", message: reply("answer B") });
		emitSession({ type: "agent_end", messages: [reply("answer B")] });
		await Bun.sleep(0);
		expect(toDelegation(sentToModel, "dA")).toEqual(["final: answer A"]);
		expect(toDelegation(sentToModel, "dB")).toEqual(["final: answer B"]);
		await controller.stop();
	});

	it("keeps the host's reports in step after the call's audio moves", async () => {
		const { controller, emit, sentToModel } = await startController({
			delegate: () => {},
			sdpOffer: undefined,
			hostDevices: () => ({ inputs: [], outputs: [] }),
			remoteAudio: { state: () => ({ endpoints: [] }) } as unknown as LiveSessionControllerOptions["remoteAudio"],
		});
		emit(delegationCreated("dA", "request A"));
		emit(delegationCreated("dB", "request B"));
		// Moving the audio retires A and B; the host still runs them, then the new request C.
		await controller.switchRoute({ kind: "host" });
		emit(delegationCreated("dC", "request C"));
		controller.reportHostWork("answer A", true);
		controller.reportHostWork("answer B", true);
		controller.reportHostWork("Loading C", false);
		controller.reportHostWork("answer C", true);
		await Bun.sleep(0);
		// Retired requests' answers reach the voice as updates, never as C's.
		const spoken = JSON.stringify(sentToModel);
		expect(spoken).toContain("answer A");
		expect(spoken).toContain("answer B");
		expect(toDelegation(sentToModel, "dC")).toEqual(["commentary: Loading C", "final: answer C"]);
		await controller.stop();
	});

	it("sends nothing for reports that arrive after the call ends", async () => {
		const { controller, emit, sentToModel } = await startController({ delegate: () => {} });
		emit(delegationCreated("dA", "request A"));
		emit(delegationCreated("dB", "request B"));
		controller.reportHostWork("answer A", true);
		await Bun.sleep(0);
		await controller.stop();
		const before = sentToModel.length;
		controller.reportHostWork("answer B", true);
		await Bun.sleep(0);
		expect(sentToModel.length).toBe(before);
	});

	it("starts the turn itself when no delegate is set", async () => {
		const { controller, emit, sentToSession } = await startController({});
		emit(delegationCreated("d1", "list the files"));
		expect(sentToSession).toEqual(["list the files"]);
		await controller.stop();
	});

	it("gives the controller a delegate that sends live_delegation frames only when the host asks", async () => {
		const frames: RpcLiveFrame[] = [];
		const created: LiveSessionControllerOptions[] = [];
		const agentSession = { settings: Settings.isolated({ "live.voice": "sol" }) } as unknown as AgentSession;
		const bridge = new RpcLiveBridge(
			agentSession,
			frame => frames.push(frame),
			options => {
				created.push(options);
				return {
					muted: false,
					sdpAnswer: "v=0 answer",
					start: async () => {},
					stop: async () => {},
					toggleMute: () => {},
				} satisfies RpcLiveSession;
			},
		);
		await bridge.start({ sdpOffer: "v=0 offer", hostDelegation: true });
		created[0]!.delegate!("open the PR list");
		expect(frames).toContainEqual({ type: "live_delegation", text: "open the PR list" });
		await bridge.stop();
		await bridge.start({ sdpOffer: "v=0 offer" });
		expect(created[1]!.delegate).toBeUndefined();
		await bridge.stop();
	});
});
