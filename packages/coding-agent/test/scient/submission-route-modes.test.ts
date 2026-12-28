/**
 * The routes that need a mode, a controller or a host of their own (see `submission-routes.test.ts`): plugin
 * hooks judge what the person or host typed before a model, a goal or a branch name holds any of it.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAutoresearchExtension } from "@oh-my-pi/pi-coding-agent/autoresearch";
import * as autoresearchGit from "@oh-my-pi/pi-coding-agent/autoresearch/git";
import * as cleanse from "@oh-my-pi/pi-coding-agent/cleanse/index";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentsHubDeps } from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import { CleanseCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/cleanse-command-controller";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { setSubmissionJudge } from "@oh-my-pi/pi-coding-agent/scient/submissions";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { useModeHarness } from "../helpers/tcodingagen19";
import { assistantMessage } from "../helpers/tcodingagen17";
import { auditRequest, settleAudit } from "./helpers/judged-text";
import { hookRunner, InProcessHooks, settle, standInJudge, until } from "./helpers/hook-session";

setDefaultTimeout(60_000);

const REFUSED = "SECRET-PLAN";
const REASON = "Keep plans out.";

afterEach(() => {
	vi.restoreAllMocks();
	settleAudit();
});

const auditedModel = () =>
	createMockModel({
		handler: context => {
			auditRequest(context.messages);
			return { content: ["done"] };
		},
	});

describe("in interactive mode", () => {
	let hooks: InProcessHooks;
	const mock = auditedModel();
	const harness = useModeHarness({
		terminal: { columns: 120, rows: 32 },
		agent: { streamFn: mock.stream },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		session: env => {
			hooks = new InProcessHooks();
			hooks.onPrompt = text => (text.includes(REFUSED) ? { deny: REASON } : { context: "Mind the budget." });
			return { extensionRunner: hookRunner({ hooks, ...env }), sideStreamFn: mock.stream };
		},
	});

	it.each([REFUSED, `set ${REFUSED}`])("sets no goal from /goal %s", async args => {
		const calls = mock.calls.length;
		await expect(harness.mode.handleGoalModeCommand(args)).rejects.toThrow(REASON);
		expect(harness.session.getGoalModeState()).toBeUndefined();
		expect(harness.mode.goalModeEnabled).toBe(false);
		expect(hooks.prompts).toEqual([REFUSED]);
		expect(mock.calls).toHaveLength(calls);
	});

	it("sets no goal from --goal", async () => {
		await expect(harness.mode.startGoalAtStartup(REFUSED)).rejects.toThrow(REASON);
		expect(harness.session.getGoalModeState()).toBeUndefined();
	});

	it("starts no guided goal interview about refused text", async () => {
		const calls = mock.calls.length;
		const showError = vi.spyOn(harness.mode, "showError").mockReturnValue(undefined);
		expect(await harness.mode.handleGuidedGoalCommand(REFUSED)).toBe(false);
		expect(showError).toHaveBeenCalledWith(expect.stringContaining(REASON));
		expect(mock.calls).toHaveLength(calls);
	});

	it("does not compact with a refused focus", async () => {
		const { mode, session } = harness;
		await session.prompt("some work");
		await session.waitForIdle();
		const calls = mock.calls.length;
		const showError = vi.spyOn(mode, "showError").mockReturnValue(undefined);
		expect(await mode.handleCompactCommand(REFUSED)).toBe("failed");
		expect(showError).toHaveBeenCalledWith(expect.stringContaining(REASON));
		expect(mock.calls).toHaveLength(calls);
	});
});

describe("text the interface would send again by itself", () => {
	let hooks: InProcessHooks;
	const mock = auditedModel();
	const harness = useModeHarness({
		terminal: { columns: 120, rows: 32 },
		agent: { streamFn: mock.stream },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		session: env => {
			hooks = new InProcessHooks();
			hooks.onPrompt = text => (text.includes(REFUSED) ? { deny: REASON } : undefined);
			return { extensionRunner: hookRunner({ hooks, ...env }), sideStreamFn: mock.stream };
		},
	});
	const reached = (text: string) => mock.calls.some(call => JSON.stringify(call.context.messages).includes(text));

	it("pauses a loop whose prompt, plain or a skill's, hooks refuse", async () => {
		const { mode, session, dir } = harness;
		vi.spyOn(mode, "showError").mockReturnValue(undefined);
		const file = path.join(dir, "SKILL.md");
		await Bun.write(file, `---\nname: x\ndescription: x\n---\n${REFUSED}\n`);
		mode.skillCommands.set("skill:x", { name: "x", description: "x", filePath: file, baseDir: dir, source: "test" });
		for (const prompt of [REFUSED, "/skill:x"]) {
			hooks.prompts.length = 0;
			mode.composer.setDraft("");
			await mode.handleLoopCommand();
			mode.setLoopPrompt(prompt);
			await submitInteractiveInput(mode, session, mode.startPendingSubmission({ text: prompt }));
			expect(hooks.prompts).toHaveLength(1);
			expect([mode.loopPrompt, mode.loopModePaused]).toEqual([undefined, true]);
			expect(mode.composer.text()).toBe(prompt);
			mode.disableLoopMode();
		}
	});

	it("stores a /btw question as withheld until hooks let it through", async () => {
		const { mode, session } = harness;
		const verdict = Promise.withResolvers<void>();
		hooks.onPrompt = () => verdict.promise.then(() => undefined);
		await mode.handleBtwCommand("NOTE-8");
		const stored = async () =>
			(await BtwHistoryStore.open(session.sessionManager.getArtifactsDir()!)).getRecords().at(-1);
		await until(() => hooks.prompts.length === 1, "the question to be judged");
		expect(await stored()).toMatchObject({ question: "NOTE-8", withheld: true });
		verdict.resolve();
		while ((await stored())?.status !== "complete") await Bun.sleep(20);
		expect((await stored())?.withheld).toBeUndefined();
	});

	it("gives a refused message typed during a compaction back and sends the others", async () => {
		const { mode, session } = harness;
		const showError = vi.spyOn(mode, "showError").mockReturnValue(undefined);
		for (const texts of [
			[`${REFUSED} first`, "kept second", "kept third"],
			["kept fourth", `${REFUSED} later`, "kept fifth"],
		]) {
			mode.composer.setDraft("");
			hooks.prompts.length = 0;
			showError.mockClear();
			for (const text of texts) mode.queueCompactionMessage(text, "followUp");
			await mode.flushCompactionQueue();
			await until(() => showError.mock.calls.length > 0, "the refusal");
			await session.waitForIdle();
			expect(showError.mock.calls).toEqual([[expect.stringContaining(REASON)]]);
			expect(mode.compactionQueuedMessages).toEqual([]);
			expect(mode.composer.text()).toBe(texts.find(text => text.includes(REFUSED))!);
			await mode.flushCompactionQueue();
			expect([...hooks.prompts].sort()).toEqual([...texts].sort());
			for (const text of texts) expect(reached(text)).toBe(!text.includes(REFUSED));
		}
	});
});

describe("a command typed with refused text", () => {
	let hooks: InProcessHooks;
	const mock = auditedModel();
	const harness = useModeHarness({
		terminal: { columns: 120, rows: 32 },
		agent: { streamFn: mock.stream },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		session: env => {
			hooks = new InProcessHooks();
			hooks.onPrompt = text => (text.includes(REFUSED) ? { deny: REASON } : undefined);
			return { extensionRunner: hookRunner({ hooks, ...env }), sideStreamFn: mock.stream };
		},
	});

	for (const command of [
		"btw",
		"force:read",
		"goal",
		"guided-goal",
		"loop",
		"omfg",
		"plan",
		"precise",
		"queue",
		"vibe",
	]) {
		it(`/${command} is judged once and reaches no model`, async () => {
			const { mode, session } = harness;
			mock.calls.length = 0;
			// These two need tools the harness does not register.
			vi.spyOn(session, "setForcedToolChoice").mockReturnValue(undefined);
			vi.spyOn(session, "activateVibeTools").mockResolvedValue(undefined);
			const waiting = mode.getUserInput();
			const refused = Promise.withResolvers<void>();
			vi.spyOn(mode, "showError").mockImplementation(message => {
				if (message.includes(REASON)) refused.resolve();
			});
			void waiting.then(input => submitInteractiveInput(mode, session, input));
			const remaining = await executeBuiltinSlashCommand(`/${command} ${REFUSED}`, { ctx: mode }).catch(
				(error: unknown) => {
					expect(String(error)).toContain(REASON);
					return true;
				},
			);
			if (typeof remaining === "string") {
				mode.onInputCallback?.(mode.startPendingSubmission({ text: remaining }));
				await refused.promise;
			}
			await until(() => hooks.prompts.length > 0, "the hook");
			await settle();
			await session.waitForIdle();
			expect(hooks.prompts).toEqual([REFUSED]);
			expect(mock.calls).toEqual([]);
		});
	}
});

describe("an agent the agents hub generates", () => {
	it("comes only from a description the hooks let through, with their context", async () => {
		using dir = TempDir.createSync("hub-judge-");
		const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		auth.keys.setRuntime("anthropic", "test-key");
		try {
			const prompts: string[] = [];
			const session = {
				subscribe: () => () => {},
				prompt: async (text: string) => void prompts.push(text),
				state: { messages: [assistantMessage("the agent")] },
				dispose: async () => {},
			};
			const create = vi
				.spyOn(sdkModule, "createAgentSession")
				.mockResolvedValue({ session } as unknown as CreateAgentSessionResult);
			const roots = () =>
				({ explicit: [], configured: [], configuredLevel: "user", mode: "explicit-only" }) as const;
			const registry = new ModelRegistry(auth);
			vi.spyOn(registry, "refresh").mockResolvedValue(undefined);
			const judge = standInJudge();
			const deps = createAgentsHubDeps(
				dir.path(),
				Settings.isolated(),
				registry,
				roots,
				undefined,
				undefined,
				undefined,
				judge,
			);
			await expect(deps.generateAgent(REFUSED, () => {})).rejects.toThrow(REASON);
			expect(create).not.toHaveBeenCalled();
			await deps.generateAgent("reviews tests", () => {});
			expect(prompts).toHaveLength(1);
			expect(prompts[0]).toContain("Mind the budget.\n\nreviews tests");
			expect(judge.seen).toEqual([REFUSED, "reviews tests"]);
		} finally {
			auth.close();
		}
	});
});

describe("/cleanse", () => {
	const start = async (args: string, typed?: string) => {
		const judge = standInJudge();
		const requests: (string | null | undefined)[] = [];
		vi.spyOn(cleanse, "runCleanse").mockImplementation(async (options, ui) => {
			// Given its session's hooks, or `null`, the run judges nothing itself.
			expect(options.pluginHooks).toBeNull();
			requests.push(options.request ?? (await ui.promptRequest?.()));
			return { status: "clean" } as unknown as Awaited<ReturnType<typeof cleanse.runCleanse>>;
		});
		const ctx = {
			shell: new Shell(),
			session: judge,
			showStatus: vi.fn(),
			showHookInput: async () => typed,
			keybindings: { keysFor: () => ["escape"], matches: () => false },
		} as unknown as InteractiveModeContext;
		const controller = new CleanseCommandController(ctx);
		await controller.start(args);
		controller.dispose();
		return { requests, seen: judge.seen };
	};

	it("gives its agents no refused request, typed with the command or when asked", async () => {
		expect(await start(`fix the ${REFUSED}`)).toEqual({ requests: [], seen: [`fix the ${REFUSED}`] });
		expect(await start("", `fix the ${REFUSED}`)).toEqual({ requests: [], seen: [`fix the ${REFUSED}`] });
	});

	it("gives them an allowed one with the hooks' context, judged once", async () => {
		const allowed = { requests: ["Mind the budget.\n\nfix the types"], seen: ["fix the types"] };
		expect(await start("fix the types")).toEqual(allowed);
		expect(await start("", "fix the types")).toEqual(allowed);
	});
});

describe("/autoresearch", () => {
	const setup = () => {
		const commands: Record<string, (args: string, ctx: ExtensionCommandContext) => Promise<void> | void> = {};
		const entries: unknown[] = [];
		const sent: unknown[][] = [];
		const noop = () => {};
		createAutoresearchExtension({
			appendEntry: (_type: string, data: unknown) => entries.push(data),
			on: noop,
			registerCommand: (name: string, command: { handler: (typeof commands)[string] }) => {
				commands[name] = command.handler;
			},
			registerShortcut: noop,
			registerTool: noop,
			getActiveTools: () => [],
			setActiveTools: async () => {},
			sendUserMessage: async (...args: unknown[]) => void sent.push(args),
		} as unknown as ExtensionAPI);
		const branch = vi
			.spyOn(autoresearchGit, "ensureAutoresearchBranch")
			.mockResolvedValue({ ok: true, branchName: null, created: false });
		const sessionManager = { getSessionId: () => "autoresearch-judge", getBranch: () => [] };
		const judge = standInJudge();
		setSubmissionJudge(sessionManager, judge);
		using dir = TempDir.createSync("autoresearch-judge-");
		const ctx = {
			cwd: dir.path(),
			hasUI: false,
			ui: { notify: noop, setWidget: noop },
			sessionManager,
		} as unknown as ExtensionCommandContext;
		return { run: async (args: string) => await commands.autoresearch!(args, ctx), entries, sent, branch, judge };
	};

	it("names no branch and sets no goal from refused text", async () => {
		const { run, entries, sent, branch } = setup();
		await expect(run(`speed up the ${REFUSED}`)).rejects.toThrow(REASON);
		expect(branch).not.toHaveBeenCalled();
		expect(entries).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("sends an allowed goal with its judgment", async () => {
		const { run, entries, sent, judge } = setup();
		await run("speed up the tests");
		expect(entries).toEqual([{ mode: "on", goal: "speed up the tests" }]);
		expect(sent).toEqual([
			["speed up the tests", { judged: { text: "speed up the tests", context: "Mind the budget." } }],
		]);
		expect(judge.seen).toEqual(["speed up the tests"]);
	});
});

describe("over RPC", () => {
	it("judges every command that carries text once, and no model gets what was refused", async () => {
		const dir = TempDir.createSync("hooks-rpc-").path();
		const client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "hooks-rpc-agent.ts")],
			cwd: dir,
			env: { SCIENT_AGENT_DIR: dir, PI_NO_TITLE: "1" },
		});
		const outcome = (request: Promise<unknown>) =>
			request.then(
				() => "accepted",
				(error: unknown) => String(error),
			);
		try {
			await client.start();
			await client.promptAndWait("first");
			await client.promptAndWait("second");
			const [target] = await client.getBranchMessages();
			const routes: Record<string, () => Promise<unknown>> = {
				steer: () => client.steer(`steer ${REFUSED}`),
				follow_up: () => client.followUp(`follow_up ${REFUSED}`),
				compact: () => client.compact(`compact ${REFUSED}`),
				handoff: () => client.handoff({ customInstructions: `handoff ${REFUSED}` }),
				navigate_tree: () =>
					client.navigateTree(target!.entryId, {
						summarize: true,
						customInstructions: `navigate_tree ${REFUSED}`,
					}),
				goal: () => client.goal("create", { objective: `goal ${REFUSED}` }),
				btw: () => client.btw(`btw ${REFUSED}`),
				prompt: () => client.prompt(`prompt ${REFUSED}`),
			};
			const outcomes: Record<string, string> = {};
			for (const [route, submit] of Object.entries(routes)) outcomes[route] = await outcome(submit());
			await client.promptAndWait("an allowed request");
			const requests = await Bun.file(path.join(dir, "requests.jsonl")).text();
			expect(requests).toContain("an allowed request");
			expect(requests).not.toContain(REFUSED);
			const seen = (await Bun.file(path.join(dir, "hooks.jsonl")).text()).trimEnd().split("\n");
			const judged = seen.map(line => String(JSON.parse(line))).filter(text => text.includes(REFUSED));
			// A side question is judged beside main's work, so the order is not fixed.
			expect(judged.sort()).toEqual(
				Object.keys(routes)
					.map(route => `${route} ${REFUSED}`)
					.sort(),
			);
			expect(await Bun.file(path.join(dir, "unjudged.jsonl")).exists()).toBe(false);
			for (const route of ["compact", "handoff", "navigate_tree", "goal"]) expect(outcomes[route]).toContain(REASON);
		} finally {
			await client.stop();
			await removeWithRetries(dir);
		}
	});
});
