import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcLoopController, type RpcLoopSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-loop";
import {
	RPC_PLAN_APPROVE_OPTION,
	RPC_PLAN_REFINE_OPTION,
	RpcPlanController,
	type RpcPlanSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-plan";
import { resolvePlanFilePath } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import {
	endLoopForUnapprovedPlan,
	handleRpcPlanCommand,
	PLAN_ENDED_LOOP,
	type RpcPlanCommandSession,
	rpcPlanHooks,
	type RpcPlanProposedFrame,
	type RpcPlanUpdatedFrame,
} from "@oh-my-pi/pi-coding-agent/scient/rpc-plan";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { PlanProposalHandler } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { readLines, removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";

describe("RPC plan mode (Scient host contract)", () => {
	let tempDir: TempDir;
	let sessionManager: SessionManager;
	let planState: PlanModeState | undefined;
	let handler: PlanProposalHandler | undefined;
	let referencePath: string | undefined;
	let referenceSent = false;
	let awaitsUser = false;
	let goalActive = false;
	let planYoloConfigured = false;
	let restrictToolNames = false;
	let tools: string[] = [];
	let frames: Array<RpcPlanProposedFrame | RpcPlanUpdatedFrame>;
	let selectAnswers: Array<{ title: string; resolve: (value: string | undefined) => void; signal: AbortSignal }>;
	let refineAnswers: Array<{ resolve: (value: string | undefined) => void; signal: AbortSignal }>;
	let loop: RpcLoopController;
	let loopFrames: unknown[];

	async function setup(settingsOverrides: Record<string, unknown> = {}) {
		const settings = Settings.isolated(settingsOverrides);
		sessionManager = SessionManager.inMemory(tempDir.path());
		const session: RpcPlanSession & RpcPlanCommandSession = {
			settings,
			sessionManager,
			isStreaming: false,
			getPlanModeState: () => planState,
			setPlanModeState: state => {
				planState = state;
			},
			setPlanProposalHandler: next => {
				handler = next ?? undefined;
			},
			setPlanReferencePath: next => {
				referencePath = next;
			},
			markPlanReferenceSent: () => {
				referenceSent = true;
			},
			awaitUserBeforePlanDecision: () => {
				awaitsUser = true;
			},
			sendPlanModeContext: async () => {},
			getEnabledToolNames: () => tools,
			getMountedToolCommandNames: () => [],
			getAllToolNames: () => tools,
			hasBuiltInTool: () => true,
			setActiveToolsByName: async next => {
				tools = next;
			},
			restoreNonMCPToolPresentation: async enabled => {
				tools = enabled;
			},
			proposeHeadRefresh: async () => {},
			getGoalModeState: () => (goalActive ? ({ status: "active" } as never) : undefined),
			planYoloConfigured,
			restrictToolNames,
		};
		// Loop mode as RPC mode runs it beside plan mode; this session is idle, so no repeat is ever sent.
		loop = new RpcLoopController(
			{
				settings,
				sessionManager,
				isDisposed: false,
				isStreaming: false,
				isRunActive: false,
				isCompacting: false,
				hasAdmittedSubmission: false,
				queuedMessageCount: 0,
				isSessionTransitioning: false,
				waitForIdle: async () => {},
				compact: async () => {},
			} as unknown as RpcLoopSession,
			{
				onUpdate: state => loopFrames.push({ type: "loop_updated", loop: state }),
				onNotice: () => {},
				onIterationDropped: () => {},
				prepare: async () => null,
			},
		);
		const controller = new RpcPlanController(
			session,
			(request, signal) => {
				const pending = Promise.withResolvers<string | undefined>();
				signal.addEventListener("abort", () => pending.resolve(undefined), { once: true });
				selectAnswers.push({ title: request.title, resolve: pending.resolve, signal });
				return pending.promise;
			},
			rpcPlanHooks(
				frame => frames.push(frame),
				signal => {
					const pending = Promise.withResolvers<string | undefined>();
					signal.addEventListener("abort", () => pending.resolve(undefined), { once: true });
					refineAnswers.push({ resolve: pending.resolve, signal });
					return pending.promise;
				},
				() => endLoopForUnapprovedPlan(loop, frame => loopFrames.push(frame)),
			),
		);
		return {
			controller,
			session,
			handle: (op: "get" | "enter" | "exit") => handleRpcPlanCommand(controller, session, { op }),
		};
	}

	async function draft(
		harness: Awaited<ReturnType<typeof setup>>,
		markdown = "# Fit the model\n\n1. Load data\n",
	): Promise<void> {
		expect(await harness.handle("enter")).toEqual({ enabled: true, planFilePath: "local://PLAN.md" });
		const localProtocolOptions = {
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		};
		await Bun.write(resolvePlanFilePath("local://PLAN.md", { localProtocolOptions, cwd: tempDir.path() }), markdown);
	}

	async function propose(signal?: AbortSignal): Promise<{ result: Promise<unknown> }> {
		if (!handler) throw new Error("plan mode installed no proposal handler");
		const asked = selectAnswers.length;
		const result = handler("PLAN", signal);
		while (selectAnswers.length === asked) await Promise.race([result, Bun.sleep(1)]);
		return { result };
	}

	const resultText = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;

	beforeEach(() => {
		tempDir = TempDir.createSync("scient-rpc-plan-");
		planState = undefined;
		handler = undefined;
		referencePath = undefined;
		referenceSent = false;
		awaitsUser = false;
		goalActive = false;
		planYoloConfigured = false;
		restrictToolNames = false;
		tools = ["read", "write", "bash"];
		frames = [];
		selectAnswers = [];
		refineAnswers = [];
		loopFrames = [];
	});

	afterEach(async () => {
		try {
			await tempDir.remove();
		} catch {}
	});

	it("emits plan_proposed with full markdown before select, and approval exits plan mode cleanly", async () => {
		const harness = await setup();
		await draft(harness);
		const { result } = await propose();
		expect(frames).toEqual([
			{ type: "plan_updated", enabled: true, planFilePath: "local://PLAN.md" },
			{
				type: "plan_proposed",
				title: "PLAN",
				planFilePath: "local://PLAN.md",
				markdown: "# Fit the model\n\n1. Load data\n",
			},
		]);
		expect(selectAnswers[0]!.title).toBe('Approve plan "PLAN" and start implementation?');
		selectAnswers[0]!.resolve(RPC_PLAN_APPROVE_OPTION);

		expect(resultText(await result)).toContain("# Fit the model");
		expect(frames.at(-1)).toEqual({ type: "plan_updated", enabled: false });
		expect(frames.filter(frame => frame.type === "plan_updated")).toHaveLength(2);
		expect(await harness.handle("get")).toEqual({ enabled: false });
		expect(handler).toBeUndefined();
		expect(referencePath).toBe("local://PLAN.md");
		expect(referenceSent).toBe(true);
		const modeChanges = sessionManager.getBranch().filter(entry => entry.type === "mode_change");
		expect(modeChanges.at(-1)).toMatchObject({ mode: "none", data: { approvedPlanFilePath: "local://PLAN.md" } });
	});

	it("keeps planning on typed select feedback and cancelled select without emitting plan_updated(false)", async () => {
		const harness = await setup();
		await draft(harness);

		// Typed select feedback goes directly to the model without calling awaitUserBeforePlanDecision.
		const first = await propose();
		selectAnswers.at(-1)!.resolve("Use a mixed model instead");
		expect(resultText(await first.result)).toContain("The user asked: Use a mixed model instead");
		expect(awaitsUser).toBe(false);
		expect((await harness.handle("get")).enabled).toBe(true);

		// Cancelled select keeps planning and lets the turn end waiting for the user.
		const second = await propose();
		selectAnswers.at(-1)!.resolve(undefined);
		expect(resultText(await second.result)).toContain("wait for their feedback");
		expect(awaitsUser).toBe(true);
		expect((await harness.handle("get")).enabled).toBe(true);
		expect(referencePath).toBeUndefined();
		expect(frames.filter(frame => frame.type === "plan_updated")).toEqual([
			{ type: "plan_updated", enabled: true, planFilePath: "local://PLAN.md" },
		]);
	});

	it("ends a loop when a plan is left unapproved, so the loop does not bring the proposal back", async () => {
		const harness = await setup();
		await draft(harness);
		expect(loop.command("3")).toEqual({ message: "Loop mode enabled.", prompt: undefined });
		loopFrames = [];

		// Feedback keeps the agent planning in the same turn: the loop goes on.
		const first = await propose();
		selectAnswers.at(-1)!.resolve("Use a mixed model instead");
		await first.result;
		expect(loop.enabled).toBe(true);
		expect(loopFrames).toEqual([]);

		// A dismissed proposal leaves the agent waiting for the user: the loop ends and says why.
		const second = await propose();
		selectAnswers.at(-1)!.resolve(undefined);
		await second.result;
		expect(awaitsUser).toBe(true);
		expect(loop.enabled).toBe(false);
		expect(loopFrames).toEqual([
			{ type: "loop_updated", loop: null },
			{ type: "notice", level: "info", message: PLAN_ENDED_LOOP, source: "loop" },
		]);

		// Without a loop, a dismissed proposal says nothing about one.
		loopFrames = [];
		const third = await propose();
		selectAnswers.at(-1)!.resolve(undefined);
		await third.result;
		expect(loopFrames).toEqual([]);
	});

	it("leaves a loop paused when Stop closes the approval or the Refine input", async () => {
		const harness = await setup();
		await draft(harness);
		loop.command("3");

		// Stop pauses the loop first, then aborts the proposing call, which closes the approval unanswered.
		const stop = new AbortController();
		const first = await propose(stop.signal);
		loop.stopForHostAbort();
		loopFrames = [];
		stop.abort();
		expect(resultText(await first.result)).toContain("wait for their feedback");
		expect(loop.state?.state).toBe("paused");
		expect(loopFrames).toEqual([]);

		// The same while the Refine input is open.
		const stopRefine = new AbortController();
		const second = await propose(stopRefine.signal);
		const refineBefore = refineAnswers.length;
		selectAnswers.at(-1)!.resolve(RPC_PLAN_REFINE_OPTION);
		while (refineAnswers.length === refineBefore) await Promise.race([second.result, Bun.sleep(1)]);
		stopRefine.abort();
		await second.result;
		expect(loop.state?.state).toBe("paused");
		expect(loopFrames).toEqual([]);

		// A Refine the user cancels is a dismissal: the loop ends.
		const third = await propose();
		const refineBefore2 = refineAnswers.length;
		selectAnswers.at(-1)!.resolve(RPC_PLAN_REFINE_OPTION);
		while (refineAnswers.length === refineBefore2) await Promise.race([third.result, Bun.sleep(1)]);
		refineAnswers.at(-1)!.resolve(undefined);
		await third.result;
		expect(loop.enabled).toBe(false);
		expect(loopFrames.at(-1)).toEqual({ type: "notice", level: "info", message: PLAN_ENDED_LOOP, source: "loop" });
	});

	it("asks follow-up input on Refine and delivers feedback, or waits if cancelled", async () => {
		const harness = await setup();
		await draft(harness);

		// Refine with concrete text
		const first = await propose();
		const refineBefore1 = refineAnswers.length;
		selectAnswers.at(-1)!.resolve(RPC_PLAN_REFINE_OPTION);
		while (refineAnswers.length === refineBefore1) await Promise.race([first.result, Bun.sleep(1)]);
		refineAnswers.at(-1)!.resolve("Add a sensitivity analysis");
		expect(resultText(await first.result)).toContain("The user asked: Add a sensitivity analysis");
		expect(awaitsUser).toBe(false);
		expect((await harness.handle("get")).enabled).toBe(true);

		// Refine followed by cancelled input
		const second = await propose();
		const refineBefore2 = refineAnswers.length;
		selectAnswers.at(-1)!.resolve(RPC_PLAN_REFINE_OPTION);
		while (refineAnswers.length === refineBefore2) await Promise.race([second.result, Bun.sleep(1)]);
		refineAnswers.at(-1)!.resolve(undefined);
		expect(resultText(await second.result)).toContain("wait for their feedback");
		expect(awaitsUser).toBe(true);
		expect((await harness.handle("get")).enabled).toBe(true);
		expect(frames.filter(frame => frame.type === "plan_updated")).toEqual([
			{ type: "plan_updated", enabled: true, planFilePath: "local://PLAN.md" },
		]);
	});

	it("aborts the open approval on plan exit so a late answer never approves", async () => {
		const harness = await setup();
		await draft(harness);
		const { result } = await propose();
		await harness.handle("exit");
		expect(selectAnswers[0]!.signal.aborted).toBe(true);
		selectAnswers[0]!.resolve(RPC_PLAN_APPROVE_OPTION);

		const text = resultText(await result);
		expect(text).toContain("was not approved, and plan mode is off");
		expect(referencePath).toBeUndefined();
		expect(frames.filter(frame => frame.type === "plan_updated")).toEqual([
			{ type: "plan_updated", enabled: true, planFilePath: "local://PLAN.md" },
			{ type: "plan_updated", enabled: false },
		]);
	});

	it("refuses to enter plan mode while a goal is active or when plan.enabled is false", async () => {
		goalActive = true;
		const withGoal = await setup();
		await expect(withGoal.handle("enter")).rejects.toThrow("Drop or finish the goal before planning.");
		expect(planState).toBeUndefined();
		expect(frames).toEqual([]);

		goalActive = false;
		const disabled = await setup({ "plan.enabled": false });
		await expect(disabled.handle("enter")).rejects.toThrow("Plan mode is disabled (plan.enabled).");
		expect(planState).toBeUndefined();
		expect(frames).toEqual([]);
	});
});

describe("RPC plan mode across sessions and /plan interop", () => {
	it("leaves plan mode exactly once on new_session and branch", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scient-rpc-plan-"));
		const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "fixtures", "live-rpc-agent.ts")], {
			cwd: dir,
			env: { ...process.env, SCIENT_AGENT_DIR: dir, PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const stderr = new Response(child.stderr).text();
		const lines = readLines(child.stdout, AbortSignal.timeout(30_000));
		const decoder = new TextDecoder();
		const notifications: Array<Record<string, unknown>> = [];
		const receive = async () => {
			const line = await lines.next();
			if (line.done) throw new Error(await stderr);
			const frame = JSON.parse(decoder.decode(line.value)) as Record<string, unknown>;
			if (frame.type === "plan_updated") notifications.push(frame);
			return frame;
		};
		const command = async (id: string, frame: object) => {
			child.stdin.write(`${JSON.stringify({ ...frame, id })}\n`);
			await child.stdin.flush();
			for (;;) {
				const reply = await receive();
				if (reply.type === "response" && reply.id === id) return reply;
			}
		};
		try {
			while ((await receive()).type !== "ready") {}
			expect(await command("enter", { type: "plan", op: "enter" })).toMatchObject({ data: { enabled: true } });
			expect(await command("state1", { type: "get_state" })).toMatchObject({ data: { planModeEnabled: true } });
			expect(await command("new", { type: "new_session" })).toMatchObject({ success: true });
			expect(await command("get", { type: "plan", op: "get" })).toMatchObject({ data: { enabled: false } });
			expect(await command("state2", { type: "get_state" })).toMatchObject({ data: { planModeEnabled: false } });
			expect(notifications.map(n => n.enabled)).toEqual([true, false]);

			child.stdin.write(`${JSON.stringify({ id: "seed", type: "prompt", message: "Branch here" })}\n`);
			await child.stdin.flush();
			for (;;) {
				const frame = await receive();
				if (frame.type !== "prompt_result" || frame.id !== "seed") continue;
				expect(frame.status).toBe("completed");
				break;
			}
			const branches = (await command("branches", { type: "get_branch_messages" })).data as {
				messages: { entryId: string }[];
			};
			expect(await command("reenter", { type: "plan", op: "enter" })).toMatchObject({ data: { enabled: true } });
			expect(await command("branch", { type: "branch", entryId: branches.messages[0]!.entryId })).toMatchObject({
				success: true,
				data: { cancelled: false },
			});
			expect(await command("branched", { type: "plan", op: "get" })).toMatchObject({ data: { enabled: false } });
			expect(await command("state3", { type: "get_state" })).toMatchObject({ data: { planModeEnabled: false } });
			expect(notifications.map(n => n.enabled)).toEqual([true, false, true, false]);
		} finally {
			child.kill();
			await child.exited;
			await removeWithRetries(dir);
		}
	}, 60_000);
});
