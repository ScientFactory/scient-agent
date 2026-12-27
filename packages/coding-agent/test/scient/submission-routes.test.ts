/**
 * Every route by which a person or host submits text: UserPromptSubmit judges the text once, before any
 * model, tool or session state holds it, and refused text never reaches a model afterwards, main or side.
 * Routes that need a mode of their own have their tests in `submission-route-modes.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { PluginHookPromptDeniedError } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/prompt-denied";
import { RpcBtwController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-btw";
import { RpcGoalController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal";
import type { RpcBtwHistoryRecord } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { BTW_INJECT_MESSAGE_TYPE, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { packSession, unpackSession } from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { type HookSession, HookSessions, until } from "./helpers/hook-session";

setDefaultTimeout(60_000);

const REFUSED = "SECRET-PLAN";

let sessions: HookSessions;
beforeEach(() => {
	sessions = new HookSessions();
});
afterEach(async () => {
	await sessions.dispose();
});

async function guarded(persist = false): Promise<HookSession> {
	const created = await sessions.create({ persist });
	created.hooks.onPrompt = text => (text.includes(REFUSED) ? { deny: "Keep plans out." } : undefined);
	return created;
}

/** Later requests, main and side, carry nothing of what was refused, and no hook sees it twice. */
async function expectWithheld(created: HookSession): Promise<void> {
	const { session, hooks, mock } = created;
	expect(hooks.prompts.filter(text => text.includes(REFUSED))).toHaveLength(1);
	await session.waitForIdle();
	const before = mock.calls.length;
	await session.prompt("an allowed request");
	await session.waitForIdle();
	await session.runEphemeralTurn({ promptText: "an allowed side question", submission: "an allowed side question" });
	expect(mock.calls.length).toBeGreaterThanOrEqual(before + 2);
	expect(created.reachedModel(REFUSED)).toBe(false);
}

const custom = (customType: string) => ({
	customType,
	content: `please ${REFUSED}`,
	display: true,
	attribution: "user" as const,
});
const inject = { ...custom(BTW_INJECT_MESSAGE_TYPE) };

const idleRoutes: Record<string, (session: AgentSession) => Promise<unknown>> = {
	prompt: session => session.prompt(REFUSED),
	"prompt with follow-ups": session => session.prompt(REFUSED, { followUps: ["and then this"] }),
	"a batch's follow-up": session => session.prompt("fine", { followUps: [REFUSED] }),
	steer: session => session.steer(REFUSED),
	"follow-up": session => session.followUp(REFUSED),
	"sendUserMessage (SDK, extensions acting for the user)": session => session.sendUserMessage(REFUSED),
	skill: session => session.promptCustomMessage(custom(SKILL_PROMPT_MESSAGE_TYPE)),
	"collab guest": session => session.promptCustomMessage(custom(COLLAB_PROMPT_MESSAGE_TYPE)),
	"steer with this": session => session.promptCustomMessage(inject),
	"a hidden message an SDK host sends for the user": session =>
		session.promptCustomMessage({ ...custom("host-note"), display: false }),
	"a custom message sent for the user": session =>
		session.sendCustomMessage(custom("host-note"), { triggerTurn: true }),
	"a custom message kept for the user's next turn": session =>
		session.sendCustomMessage({ ...custom("host-note"), display: false }, { deliverAs: "nextTurn" }),
	"the structured arguments of a skill an SDK host sends": async session => {
		const skill = { name: "plan", filePath: "/skills/plan/SKILL.md", baseDir: "/skills/plan" };
		const built = await session.renderUserSkillPrompt(
			skill,
			{ args: REFUSED, argsRichText: [`please ${REFUSED} with `, { type: "skill", name: "other" }] },
			"Plan the work.",
		);
		// Kept beside the message's text, which a model gets with it.
		expect(built.message).not.toContain(REFUSED);
		await session.sendCustomMessage(
			{ ...custom(SKILL_PROMPT_MESSAGE_TYPE), content: built.message, details: built.details },
			{ triggerTurn: true },
		);
	},
	"side question": session => session.runEphemeralTurn({ promptText: `<q>${REFUSED}</q>`, submission: REFUSED }),
};

describe("a refused submission", () => {
	for (const [route, submit] of Object.entries(idleRoutes)) {
		it(`never reaches a model by ${route}`, async () => {
			const created = await guarded();
			await expect(submit(created.session)).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
			await expectWithheld(created);
		});
	}

	const busyRoutes: Record<string, (session: AgentSession) => Promise<unknown>> = {
		"a queued prompt": session => session.prompt(REFUSED, { streamingBehavior: "followUp" }),
		"a steering prompt": session => session.prompt(REFUSED, { streamingBehavior: "steer" }),
		"an aside prompt": session => session.prompt(REFUSED, { streamingBehavior: "aside" }),
		steer: session => session.steer(REFUSED),
		"follow-up": session => session.followUp(REFUSED),
		"ACP input joining the turn": session => session.joinActiveTurn(REFUSED),
		"a queued skill": session =>
			session.promptCustomMessage(custom(SKILL_PROMPT_MESSAGE_TYPE), { streamingBehavior: "followUp" }),
	};
	for (const [route, submit] of Object.entries(busyRoutes)) {
		it(`never reaches a model by ${route} while a run is live`, async () => {
			const live = Promise.withResolvers<void>();
			const created = await sessions.create({
				reply: async index => {
					if (index === 0) await live.promise;
					return { content: ["done"] };
				},
			});
			created.hooks.onPrompt = text => (text.includes(REFUSED) ? { deny: "no" } : undefined);
			const run = created.session.prompt("start");
			await until(() => created.mock.calls.length === 1, "the run");
			await expect(submit(created.session)).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
			live.resolve();
			await run;
			await expectWithheld(created);
		});
	}

	it("goes with its hook's context, ahead of it, as a custom message sent for the user", async () => {
		const created = await guarded();
		created.hooks.onPrompt = () => ({ context: "Mind the budget." });
		await created.session.sendCustomMessage({ ...custom("host-note"), content: "NOTE-9" }, { triggerTurn: true });
		await created.session.waitForIdle();
		expect(created.mock.calls).toHaveLength(1);
		const [context, note] = created.positions("Mind the budget.", "NOTE-9");
		expect(context).toBeGreaterThan(-1);
		expect(note).toBeGreaterThan(context);
	});

	it("is judged as the model would get it, after a template or a command rewrote it", async () => {
		const created = await guarded();
		const { session, hooks } = created;
		session.setMCPPromptCommands([
			{
				path: "expand",
				resolvedPath: "expand",
				source: "project",
				command: { name: "expand", description: "expand", execute: async () => `do ${REFUSED}` },
			},
		]);
		await expect(session.prompt("/expand")).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
		expect(hooks.prompts).toEqual([`do ${REFUSED}`]);
		await expectWithheld(created);
	});

	it("never reaches a model by /schedule, which sends it once and hands it back", async () => {
		const created = await guarded();
		const { session, hooks } = created;
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));
		session.scheduledPrompts.start();
		session.scheduledPrompts.add(REFUSED, Date.now());
		await until(() => dropped.length > 0, "the scheduled prompt coming back");
		expect(dropped).toEqual([REFUSED]);
		expect(session.scheduledPrompts.prompts).toEqual([]);
		expect(hooks.prompts).toEqual([REFUSED]);
		await expectWithheld(created);
	});

	it.each(["steer", "followUp"] as const)(
		"is judged once when it is queued as a %s with its judgment",
		async deliverAs => {
			const gate = Promise.withResolvers<void>();
			const created = await sessions.create({
				reply: async index => {
					if (index === 0) await gate.promise;
					return { content: ["done"] };
				},
			});
			created.hooks.onPrompt = text => (text === "update" ? { context: "Mind the budget." } : undefined);
			const run = created.session.prompt("start");
			await until(() => created.mock.calls.length === 1, "the run to start");
			const judged = await created.session.judgeSubmission("update");
			await created.session.sendUserMessage("update", { deliverAs, judged });
			gate.resolve();
			await run;
			await created.session.waitForIdle();
			expect(created.hooks.prompts).toEqual(["start", "update"]);
			expect(created.positions("update", "Mind the budget.").every(at => at > 0)).toBe(true);
		},
	);

	it("is judged anew when a judgment was made for other text", async () => {
		const created = await guarded();
		await expect(created.session.prompt(REFUSED, { judged: { text: "something else" } })).rejects.toBeInstanceOf(
			PluginHookPromptDeniedError,
		);
		await expectWithheld(created);
	});
});

describe("text a session hands back to be edited or sent again", () => {
	it("is judged again when it is sent from the point a rewind or the tree returned to", async () => {
		const created = await guarded(true);
		const { session, hooks, mock } = created;
		for (const text of ["NOTE-1", "NOTE-2"]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		const entry = (text: string) => session.getUserMessagesForBranching().find(found => found.text === text)!.entryId;
		hooks.onPrompt = () => ({ deny: "No more notes." });
		hooks.prompts.length = 0;
		const { editorText } = await session.navigateTree(entry("NOTE-2"));
		const { selectedText } = await session.branch(entry("NOTE-1"));
		expect([editorText, selectedText]).toEqual(["NOTE-2", "NOTE-1"]);
		for (const text of [editorText!, selectedText]) {
			await expect(session.prompt(text)).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
		}
		expect(hooks.prompts).toEqual(["NOTE-2", "NOTE-1"]);
		expect(mock.calls).toHaveLength(2);
	});

	it("is not in the session file until a hook let it through, so no resume after a crash replays it", async () => {
		const created = await guarded(true);
		const { session, hooks } = created;
		await session.prompt("an allowed request");
		await session.waitForIdle();
		const verdict = Promise.withResolvers<void>();
		hooks.onPrompt = async () => {
			await verdict.promise;
			return { deny: "Keep plans out." };
		};
		const pending = session.prompt(REFUSED).catch((error: unknown) => error);
		await until(() => hooks.prompts.includes(REFUSED), "the hook");
		const stored = async () => {
			await session.sessionManager.flush();
			return await Bun.file(session.sessionManager.getSessionFile()!).text();
		};
		expect(await stored()).not.toContain(REFUSED);
		verdict.resolve();
		expect(await pending).toBeInstanceOf(PluginHookPromptDeniedError);
		expect(await stored()).not.toContain(REFUSED);
		expect(await stored()).toContain("an allowed request");
	});
});

describe("/btw over RPC", () => {
	/** An RPC side-question controller whose settled records can be awaited. */
	function btw(session: AgentSession) {
		const records: RpcBtwHistoryRecord[] = [];
		const controller = new RpcBtwController(session, frame => {
			if (frame.type === "btw_record") records.push(frame.record);
		});
		const ask = async (question: string, topic?: string) => {
			const seen = records.length;
			await controller.ask(question, topic);
			await until(
				() => records.slice(seen).some(record => (record.followUps?.at(-1) ?? record).status !== "running"),
				`the answer to ${question}`,
			);
			return records.at(-1)!;
		};
		return { controller, ask, records };
	}

	it("leaves a refused first question out of the follow-ups after it", async () => {
		const created = await guarded(true);
		const { ask } = btw(created.session);
		const refused = await ask(`what about ${REFUSED}?`);
		expect(refused).toMatchObject({ status: "error", question: `what about ${REFUSED}?` });
		expect(created.mock.calls).toHaveLength(0);
		const answered = await ask("an allowed follow-up", refused.id);
		expect(answered.followUps?.at(-1)?.status).toBe("complete");
		expect(created.reachedModel("an allowed follow-up")).toBe(true);
		// The host's record keeps its released shape.
		expect(JSON.stringify([refused, answered])).not.toContain("withheld");
		await expectWithheld(created);
	});

	it("leaves a refused follow-up out of later ones, and keeps the allowed turns", async () => {
		const created = await guarded(true);
		const { ask } = btw(created.session);
		const topic = await ask("first question");
		await ask(`second ${REFUSED}`, topic.id);
		await ask("third question", topic.id);
		const last = created.request(created.mock.calls.length - 1);
		expect(last).toContain("first question");
		expect(last).toContain("third question");
		await expectWithheld(created);
	});

	it("still withholds a refused question after the topic is reopened", async () => {
		const created = await guarded(true);
		const first = btw(created.session);
		const refused = await first.ask(`what about ${REFUSED}?`);
		await first.controller.close();
		const reopened = btw(created.session);
		await reopened.ask("an allowed follow-up", refused.id);
		expect(created.reachedModel("an allowed follow-up")).toBe(true);
		await expectWithheld(created);
	});

	it("withholds a question cancelled before its judging began, also after the topic is reopened", async () => {
		const created = await guarded(true);
		const first = btw(created.session);
		const { id } = await first.controller.ask(`what about ${REFUSED}?`);
		expect(first.controller.cancel()).toBe(true);
		await first.controller.close();
		const reopened = btw(created.session);
		await reopened.ask("an allowed follow-up", id);
		expect(created.hooks.prompts).toEqual(["an allowed follow-up"]);
		expect(created.reachedModel("an allowed follow-up")).toBe(true);
		expect(created.reachedModel(REFUSED)).toBe(false);
	});

	it("reads a question back as withheld after a crash before its verdict, also from an exported session", async () => {
		const created = await guarded(true);
		const verdict = Promise.withResolvers<void>();
		created.hooks.onPrompt = () => verdict.promise.then(() => undefined);
		const { controller, records } = btw(created.session);
		const manager = created.session.sessionManager;
		// What another process finds on disk is what a crash would leave, before the hooks start and while they decide.
		await controller.ask("undecided question");
		const [first] = (await BtwHistoryStore.open(manager.getArtifactsDir()!)).getRecords();
		expect(first?.withheld).toBe(true);
		await until(() => created.hooks.prompts.length === 1, "the question to be judged");
		const left = path.join(sessions.dir, "crashed", path.basename(manager.getSessionFile()!));
		await fs.cp(manager.getSessionFile()!, left);
		await fs.cp(manager.getArtifactsDir()!, left.slice(0, -".jsonl".length), { recursive: true });
		const archive = path.join(sessions.dir, "session.tar");
		await packSession(left, archive);
		const sessionDir = path.join(sessions.dir, "unpacked");
		const { sessionFile } = await unpackSession(archive, { cwd: sessions.dir, sessionDir });
		for (const file of [left, sessionFile]) {
			const [record] = (await BtwHistoryStore.open(file.slice(0, -".jsonl".length))).getRecords();
			expect(record).toMatchObject({ question: "undecided question", withheld: true });
		}
		verdict.resolve();
		await until(() => records.at(-1)?.status !== "running", "the answer");
		await controller.close();
		const [released] = (await BtwHistoryStore.open(manager.getArtifactsDir()!)).getRecords();
		expect(released?.withheld).toBeUndefined();
	});

	it("withholds a question whose judging was interrupted", async () => {
		const created = await guarded(true);
		const verdict = Promise.withResolvers<void>();
		const judge = created.hooks.onPrompt;
		created.hooks.onPrompt = async text => {
			if (text.includes("undecided")) await verdict.promise;
			return await judge(text);
		};
		const { controller, ask, records } = btw(created.session);
		const started = await controller.ask("undecided question");
		await until(() => created.hooks.prompts.length === 1, "the question to be judged");
		await controller.cancel();
		verdict.resolve();
		await until(() => records.at(-1)?.status !== "running", "the cancelled record");
		await ask("an allowed follow-up", started.id);
		expect(created.reachedModel("undecided question")).toBe(false);
	});

	it("withholds what a stored topic lists, and every unanswered turn when the list cannot be read", async () => {
		const created = await guarded(true);
		const { controller, ask } = btw(created.session);
		const refused = await ask(`what about ${REFUSED}?`);
		await controller.close();
		const artifacts = created.session.sessionManager.getArtifactsDir()!;
		const directory = `${artifacts}/btw-history`;
		const list = `${directory}/entry-${refused.id}.withheld`;
		expect(await Bun.file(list).json()).toEqual([0]);
		await Bun.write(list, "not json");
		const store = await BtwHistoryStore.open(artifacts);
		const record = store.getRecords().find(entry => entry.id === refused.id)!;
		expect(record.withheld).toBe(true);
	});

	it("replays earlier side turns without the withheld ones", async () => {
		const created = await guarded();
		const withheld = { question: REFUSED, answer: "", status: "error" as const, withheld: true as const };
		await runBtwTurn(created.session, {
			question: "now",
			history: [withheld, { question: "asked before", answer: "answered", status: "complete" }],
			conversationKey: "btw:1:0",
			onTextDelta: () => {},
			signal: new AbortController().signal,
		} as unknown as Parameters<typeof runBtwTurn>[1]);
		expect(created.request(0)).toContain("asked before");
		expect(created.reachedModel(REFUSED)).toBe(false);
	});
});

describe("routes that turn text into something other than a prompt", () => {
	const runtime = (created: HookSession, output: string[] = []) =>
		({
			session: created.session,
			settings: created.session.settings,
			sessionManager: created.session.sessionManager,
			cwd: sessions.dir,
			output: (text: string) => void output.push(text),
			refreshCommands: () => {},
			reloadPlugins: async () => {},
			startGuidedGoal: (initial: string) => new RpcGoalController(created.session).startGuided(initial),
		}) as unknown as SlashCommandRuntime;

	it("sets no goal from a refused objective, by RPC or by command", async () => {
		for (const command of [REFUSED, `set ${REFUSED}`]) {
			const created = await guarded();
			const goals = new RpcGoalController(created.session);
			await expect(goals.runCommand(command)).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
			expect(created.session.getGoalModeState()).toBeUndefined();
			await expectWithheld(created);
		}
		const created = await guarded();
		await expect(
			new RpcGoalController(created.session).handle({ op: "create", objective: REFUSED }),
		).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
		expect(created.session.getGoalModeState()).toBeUndefined();
		await expectWithheld(created);
	});

	it("judges an allowed goal once and gives the agent the hooks' context", async () => {
		const created = await guarded();
		created.hooks.onPrompt = () => ({ context: "Mind the budget." });
		const started = await new RpcGoalController(created.session).runCommand("ship the release");
		expect(started.judged).toMatchObject({ text: "ship the release" });
		await created.session.prompt(started.prompt!, { judged: started.judged });
		await created.session.waitForIdle();
		expect(created.hooks.prompts).toEqual(["ship the release"]);
		expect(created.request(0)).toContain("Mind the budget.");
	});

	it("does not summarize with a refused compaction focus", async () => {
		const created = await guarded();
		await created.session.prompt("some work");
		await created.session.waitForIdle();
		const before = created.mock.calls.length;
		const output: string[] = [];
		await executeAcpBuiltinSlashCommand(`/compact ${REFUSED}`, runtime(created, output)).catch((error: unknown) =>
			output.push(String(error)),
		);
		expect(output.join("\n")).toContain("Keep plans out.");
		expect(created.mock.calls).toHaveLength(before);
		await expectWithheld(created);
	});

	it("sends no /ratchet or /guided-goal kickoff made of refused text", async () => {
		for (const command of ["ratchet", "guided-goal"]) {
			const created = await guarded();
			const { session } = created;
			const goals = new RpcGoalController(session);
			// What the two need of a session: the ratchet's tools and prelude, a host with a goal controller.
			const tools = vi.spyOn(session, "getEnabledToolNames").mockReturnValue(["eval", "task"]);
			const preludes = vi
				.spyOn(session, "getEvalPreludes")
				.mockReturnValue([{ name: "ratchet" } as EvalPreludeDefinition]);
			const result = await executeAcpBuiltinSlashCommand(`/${command} ${REFUSED}`, {
				...runtime(created),
				startGuidedGoal: (initial: string) => goals.startGuided(initial),
			});
			for (const spy of [tools, preludes]) spy.mockRestore();
			if (!result || !("prompt" in result)) throw new Error(`/${command} returned no kickoff`);
			await expect(session.prompt(result.prompt, { judged: result.judged })).rejects.toBeInstanceOf(
				PluginHookPromptDeniedError,
			);
			expect(created.hooks.prompts).toHaveLength(1);
			expect(created.mock.calls).toHaveLength(0);
			expect(session.getGoalModeState()).toBeUndefined();
			await expectWithheld(created);
		}
	});
});

describe("without plugin hooks", () => {
	it("judges nothing and keeps every route as it was", async () => {
		const created = await guarded();
		created.runner.setPortableHooks(undefined);
		await created.session.prompt(REFUSED);
		await created.session.waitForIdle();
		const goal = await new RpcGoalController(created.session).runCommand("ship it");
		expect(goal.judged).toBeUndefined();
		expect(created.session.judgesSubmissions).toBe(false);
		expect(created.hooks.prompts).toEqual([]);
		expect(created.reachedModel(REFUSED)).toBe(true);
	});
});
