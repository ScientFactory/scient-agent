/** Submissions keep the order they arrived in while plugin hooks judge them, whether running or queued. */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { PluginHookPromptDeniedError } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/prompt-denied";
import { SubmissionOrder } from "@oh-my-pi/pi-coding-agent/scient/submission-order";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type HookSession, HookSessions, InProcessHooks, settle, until } from "./helpers/hook-session";

setDefaultTimeout(60_000);

let sessions: HookSessions;
beforeEach(() => {
	sessions = new HookSessions();
});
afterEach(async () => {
	await sessions.dispose();
});

const ordered = (positions: number[]) => {
	expect(positions[0]).toBeGreaterThan(-1);
	expect(positions).toEqual(positions.toSorted((a, b) => a - b));
};

/** A session whose first run stays open until `finish()`, and whose hook on `slow` waits for `judge()`. */
async function busySession(slow: string, denied = false) {
	const run = Promise.withResolvers<void>();
	const verdict = Promise.withResolvers<void>();
	const hooks = new InProcessHooks();
	hooks.onPrompt = async text => {
		if (text !== slow) return undefined;
		await verdict.promise;
		return denied ? { deny: "no" } : undefined;
	};
	const created = await sessions.create({
		hooks,
		reply: async index => {
			if (index === 0) await run.promise;
			return { content: [`reply ${index}`] };
		},
	});
	return { ...created, finish: run.resolve, judge: verdict.resolve };
}

const started = ({ mock }: HookSession) => until(() => mock.calls.length > 0, "the first run");

describe("submission order while hooks judge", () => {
	const later: Record<string, (session: AgentSession) => Promise<unknown>> = {
		"follow-up": session => session.followUp("B"),
		"queued prompt": session => session.prompt("B", { streamingBehavior: "followUp" }),
		"queued batch": session => session.prompt("B", { streamingBehavior: "followUp", followUps: ["B2"] }),
	};
	for (const [name, send] of Object.entries(later)) {
		for (const slow of ["A1", "A2"]) {
			it(`keeps a batch queued during a run ahead of a later ${name} (slow ${slow})`, async () => {
				const created = await busySession(slow);
				const { session, finish, judge } = created;
				const run = session.prompt("start");
				await started(created);
				const batch = session.prompt("A1", { streamingBehavior: "followUp", followUps: ["A2"] });
				await settle();
				const other = send(session);
				await settle();
				judge();
				await Promise.all([batch, other]);
				finish();
				await run;
				await session.waitForIdle();
				ordered(created.positions('"A1"', '"A2"', '"B"'));
			});
		}
	}

	it("does not run a later follow-up when the run ends while an earlier batch is still judged", async () => {
		const created = await busySession("A2");
		const { session, finish, judge, mock, hooks } = created;
		const judgeRest = hooks.onPrompt;
		const last = Promise.withResolvers<void>();
		hooks.onPrompt = async text => (text === "A1" ? void (await last.promise) : await judgeRest(text));
		const run = session.prompt("start");
		await started(created);
		const batch = session.prompt("A1", { streamingBehavior: "followUp", followUps: ["A2"] });
		await until(() => hooks.prompts.includes("A2"), "the batch's follow-up to be judged");
		// Judged between the two messages of the batch, so it is queued first.
		const other = session.followUp("B");
		await settle();
		judge();
		await other;
		await until(() => hooks.prompts.includes("A1"), "the batch's first message to be judged");
		finish();
		await run;
		await settle();
		// Only the first run happened: B waits on its queue for A.
		expect(mock.calls).toHaveLength(1);
		last.resolve();
		await batch;
		await session.waitForIdle();
		ordered(created.positions('"A1"', '"A2"', '"B"'));
	});

	it("runs a later follow-up when hooks refuse the batch queued before it", async () => {
		const created = await busySession("A1", true);
		const { session, finish, judge } = created;
		const run = session.prompt("start");
		await started(created);
		const batch = session
			.prompt("A1", { streamingBehavior: "followUp", followUps: ["A2"] })
			.catch((error: unknown) => error);
		await settle();
		const other = session.followUp("B");
		judge();
		expect(await batch).toBeInstanceOf(PluginHookPromptDeniedError);
		await other;
		finish();
		await run;
		await session.waitForIdle();
		expect(created.reachedModel('"B"')).toBe(true);
		expect(created.reachedModel('"A1"')).toBe(false);
		expect(created.reachedModel('"A2"')).toBe(false);
	});

	it("keeps a steering batch ahead of a later steer", async () => {
		const created = await busySession("A1");
		const { session, finish, judge } = created;
		const run = session.prompt("start");
		await started(created);
		const batch = session.prompt("A1", { streamingBehavior: "steer", followUps: ["A2"] });
		await settle();
		const other = session.steer("B");
		await settle();
		judge();
		await Promise.all([batch, other]);
		finish();
		await run;
		await session.waitForIdle();
		ordered(created.positions('"A1"', '"B"', '"A2"'));
	});

	it("keeps two batches and the messages between them in order", async () => {
		const created = await busySession("A1");
		const { session, finish, judge } = created;
		const run = session.prompt("start");
		await started(created);
		await session.followUp("first");
		const sent = [
			session.prompt("A1", { streamingBehavior: "followUp", followUps: ["A2"] }),
			session.followUp("between"),
			session.prompt("C1", { streamingBehavior: "followUp", followUps: ["C2"] }),
			session.followUp("last"),
		];
		await settle();
		judge();
		await Promise.all(sent);
		finish();
		await run;
		await session.waitForIdle();
		ordered(created.positions('"first"', '"A1"', '"A2"', '"between"', '"C1"', '"C2"', '"last"'));
	});

	it("lets a running tool's own follow-up through while an earlier prompt waits for that run", async () => {
		// The agent started this run itself, so the judged prompt waits it out; nothing may wait for that prompt in turn.
		const created = await busySession("A1");
		const { session, finish, judge } = created;
		void session.sendCustomMessage(
			{ customType: "note", content: "wake", display: false, attribution: "agent" },
			{ triggerTurn: true },
		);
		await started(created);
		const batch = session.prompt("A1", { followUps: ["A2"] });
		await settle();
		judge();
		// Resolves although A1 has not started.
		await session.followUp("B");
		expect(created.reachedModel('"A1"')).toBe(false);
		finish();
		await batch;
		await session.waitForIdle();
		ordered(created.positions('"A1"', '"A2"', '"B"'));
	});

	it.each(["followUp", "steer"] as const)(
		"keeps a custom message sent for the user ahead of a later message, with its hook's context (%s)",
		async deliverAs => {
			const created = await busySession("FIRST");
			const { session, finish, judge, hooks } = created;
			const judgeSlowly = hooks.onPrompt;
			hooks.onPrompt = async text => {
				await judgeSlowly(text);
				return text === "FIRST" ? { context: "Mind the budget." } : undefined;
			};
			const run = session.prompt("start");
			await started(created);
			const note = { customType: "host-note", content: "FIRST", display: true, attribution: "user" as const };
			const sent = [
				session.sendCustomMessage(note, { deliverAs }),
				session.sendUserMessage("SECOND", { deliverAs }),
			];
			await settle();
			judge();
			await Promise.all(sent);
			finish();
			await run;
			await session.waitForIdle();
			expect(hooks.prompts).toEqual(["start", "FIRST", "SECOND"]);
			ordered(created.positions("Mind the budget.", "FIRST", "SECOND"));
		},
	);

	it("lets later messages reach the run a custom message sent for the user started", async () => {
		const created = await busySession("");
		const { session, finish } = created;
		const note = { customType: "host-note", content: "FIRST", display: true, attribution: "user" as const };
		const sent = session.sendCustomMessage(note, { triggerTurn: true });
		await started(created);
		// Resolves although the run it started goes on.
		await session.sendUserMessage("SECOND", { deliverAs: "steer" });
		finish();
		await sent;
		await session.waitForIdle();
		ordered(created.positions("FIRST", "SECOND"));
	});

	it("leaves the queue alone in a session without hooks", async () => {
		const created = await sessions.create({ hooks: new InProcessHooks([]) });
		const { session } = created;
		await session.withQueueDrainPaused(async () => {
			await session.followUp("one");
			await session.followUp("two");
			expect(session.agent.holdsFollowUp?.(session.agent.peekFollowUpQueue()[0])).toBe(false);
			expect(JSON.stringify(session.agent.peekFollowUpQueue())).toMatch(/"one".*"two"/);
			session.clearQueue();
		});
		expect(created.hooks.prompts).toEqual([]);
	});
});

describe("SubmissionOrder", () => {
	const message = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 0 });

	it("puts a group ahead of everything that arrived after it, numbered or not", () => {
		const order = new SubmissionOrder();
		const before = message("before");
		const first = order.take("followUp", [before]);
		const second = order.take("followUp", [before]);
		const b = message("b");
		expect(order.arrange([before, b], [b], second)).toBeUndefined();
		const unnumbered = message("agent note");
		const a = message("a");
		expect(order.arrange([before, b, unnumbered, a], [a], first)).toEqual([before, a, b, unnumbered]);
	});

	it("holds only what arrived after an undecided submission", () => {
		const order = new SubmissionOrder();
		const first = order.take("followUp", []);
		const second = order.take("followUp", []);
		const [a, b] = [message("a"), message("b")];
		order.arrange([a], [a], first);
		order.arrange([b], [b], second);
		expect([order.holds(a), order.holds(b)]).toEqual([false, true]);
		expect(order.settle(first)).toBe(true);
		expect(order.settle(first)).toBe(false);
		expect(order.holds(b)).toBe(false);
	});
});
