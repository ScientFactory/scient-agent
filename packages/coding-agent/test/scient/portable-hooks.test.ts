/**
 * Portable hooks end to end: real handler processes (a Bun script, and a plugin-relative
 * `./hooks/handler` that is a `.cmd` on Windows and a shell script elsewhere), driven through the
 * hooks engine and through the extension runner and tool wrapper the agent uses.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import { Agent, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	PortableHookEvent,
	PortableHookPlugin,
} from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-hooks-format";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	Extension,
	ExtensionActions,
	ExtensionContextActions,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import {
	PluginHookPromptDeniedError,
	PORTABLE_HOOK_CONTEXT_MESSAGE_TYPE,
	PortableHooks,
	type PortableHookScope,
} from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/index";
import type { PortableToolProfile } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/tool-profiles";
import {
	DISABLE_PLUGIN_HOOKS_ENV,
	PLUGIN_HOOKS_SOURCE_ID,
	resolveSessionPluginHooks,
} from "@oh-my-pi/pi-coding-agent/scient/plugin-hooks";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";

const IS_WINDOWS = process.platform === "win32";

// Every hook is a real process; a cold Bun start can take seconds on a scanned Windows disk.
setDefaultTimeout(60_000);

/**
 * The handler: logs what it received to `$PLUGIN_DATA/calls.jsonl`, then answers from
 * `$PLUGIN_ROOT/responses.json` keyed by event (`output`, `raw` bytes, an `exit` status or a delay).
 */
const HANDLER_SOURCE = `
import { appendFileSync, readFileSync } from "node:fs";
const input = JSON.parse(await Bun.stdin.text());
appendFileSync(process.env.PLUGIN_DATA + "/calls.jsonl", JSON.stringify({
	argv: process.argv.slice(2),
	input,
	cwd: process.cwd(),
	root: process.env.PLUGIN_ROOT,
	marker: process.env.HOOK_TEST_MARKER,
	pid: process.pid,
}) + "\\n");
const responses = JSON.parse(readFileSync(process.env.PLUGIN_ROOT + "/responses.json", "utf8"));
const response = responses[input.hook_event_name];
if (response === undefined) process.exit(0);
if (response.sleepMs) await Bun.sleep(response.sleepMs);
if (response.exit !== undefined) {
	process.stderr.write("handler failed on purpose");
	process.exit(response.exit);
}
process.stdout.write(response.raw ?? JSON.stringify(response.output));
`;

interface Call {
	argv: string[];
	input: Record<string, unknown>;
	cwd: string;
	root: string;
	marker?: string;
	pid: number;
}

type Responses = Partial<
	Record<PortableHookEvent, { output?: unknown; raw?: string; exit?: number; sleepMs?: number }>
>;

const bunDir = path.dirname(process.execPath);
const handlerEnv = () => ({
	...(process.env as Record<string, string>),
	PATH: `${bunDir}${path.delimiter}${process.env.PATH ?? ""}`,
	HOOK_TEST_MARKER: "from-agent-env",
});

let temp: TempDir;

beforeEach(() => {
	temp = TempDir.createSync("portable-hooks-");
});
afterEach(() => {
	temp.removeSync();
});

/** Writes a plugin whose every event runs the Bun handler; `launcher` runs it through `./hooks/handler`. */
function makePlugin(
	name: string,
	responses: Responses,
	options: {
		/** Run the handler through `./hooks/handler`; `shell` keeps the launcher's shell as its parent. */
		launcher?: "exec" | "shell";
		events?: PortableHookEvent[];
		args?: string[];
	} = {},
): PortableHookPlugin {
	fs.mkdirSync(temp.join(name), { recursive: true });
	const root = fs.realpathSync(temp.join(name));
	const data = temp.join(`${name}-data`);
	fs.mkdirSync(data, { recursive: true });
	fs.writeFileSync(path.join(root, "handler.ts"), HANDLER_SOURCE);
	fs.writeFileSync(path.join(root, "responses.json"), JSON.stringify(responses));
	let handler = { command: "bun", args: [path.join(root, "handler.ts"), ...(options.args ?? [])] };
	if (options.launcher) {
		fs.mkdirSync(path.join(root, "hooks"), { recursive: true });
		if (IS_WINDOWS) {
			fs.writeFileSync(
				path.join(root, "hooks", "handler.cmd"),
				`@"${process.execPath}" "%~dp0..\\handler.ts" %*\r\n`,
			);
		} else {
			const exec = options.launcher === "exec" ? "exec " : "";
			fs.writeFileSync(
				path.join(root, "hooks", "handler"),
				`#!/bin/sh\n${exec}"${process.execPath}" "$(dirname "$0")/../handler.ts" "$@"\n`,
				{ mode: 0o755 },
			);
		}
		handler = { command: path.join(root, "hooks", "handler"), args: options.args ?? [] };
	}
	const events = options.events ?? ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"];
	return {
		name,
		displayName: `${name} plugin`,
		root,
		data,
		handlers: Object.fromEntries(events.map(event => [event, [handler]])),
	};
}

function calls(plugin: PortableHookPlugin): Call[] {
	const file = path.join(plugin.data, "calls.jsonl");
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as Call);
}

const engine = (plugins: PortableHookPlugin[], timeoutMs?: number) =>
	new PortableHooks(plugins, { env: handlerEnv, timeoutMs });

function scope(reports: string[] = []): PortableHookScope {
	return { cwd: temp.path(), sessionId: "session-1", report: message => reports.push(message) };
}

/** A tool that declares the shell profile, as the bash tool does. */
const shellTool = {
	portableToolProfile: (args: Record<string, unknown>): PortableToolProfile | undefined =>
		typeof args.command === "string" ? { name: "shell", input: { command: args.command } } : undefined,
};

describe("portable hooks engine", () => {
	it("gives SessionStart the common fields once per new root session", async () => {
		const plugin = makePlugin("start", { SessionStart: { output: { additional_context: "Use the checklist." } } });
		const hooks = engine([plugin]);
		hooks.bindRootSession(() => "root-7");
		expect(await hooks.sessionStart(scope(), true)).toEqual([{ plugin: "start plugin", text: "Use the checklist." }]);
		expect(await hooks.sessionStart(scope(), true)).toEqual([]);
		const [call] = calls(plugin);
		expect(call.input).toEqual({ hook_event_name: "SessionStart", session_id: "root-7", cwd: temp.path() });
		// The handler runs in the plugin root with the agent's environment plus PLUGIN_ROOT/PLUGIN_DATA.
		expect([fs.realpathSync(call.cwd), call.root, call.marker]).toEqual([plugin.root, plugin.root, "from-agent-env"]);
	});

	it("skips SessionStart for a resumed session but runs it for one created by a fork", async () => {
		const plugin = makePlugin("start", { SessionStart: { output: { additional_context: "ctx" } } });
		const hooks = engine([plugin]);
		let id = "resumed";
		hooks.bindRootSession(() => id);
		expect(await hooks.sessionStart(scope(), false)).toEqual([]);
		id = "forked";
		hooks.markNewRootSession("forked");
		expect(await hooks.sessionStart(scope(), false)).toHaveLength(1);
		expect(calls(plugin).map(call => call.input.session_id)).toEqual(["forked"]);
	});

	it("denies a prompt when any handler denies, and then delivers no context", async () => {
		const denier = makePlugin("denier", {
			UserPromptSubmit: { output: { decision: "deny", reason: "Name a target version." } },
		});
		const helper = makePlugin("helper", { UserPromptSubmit: { output: { additional_context: "extra" } } });
		const both = await engine([denier, helper]).userPromptSubmit("Prepare the release.", scope());
		expect(both).toEqual({ denials: [{ plugin: "denier plugin", text: "Name a target version." }], contexts: [] });
		expect(calls(denier)[0].input).toMatchObject({
			hook_event_name: "UserPromptSubmit",
			prompt: "Prepare the release.",
		});
		const alone = await engine([helper]).userPromptSubmit("hi", scope());
		expect(alone).toEqual({ denials: [], contexts: [{ plugin: "helper plugin", text: "extra" }] });
	});

	it("lets deny win over allow and records an allow only for the exact input", async () => {
		const allower = makePlugin("allower", { PreToolUse: { output: { decision: "allow" } } });
		const denier = makePlugin("denier", {
			PreToolUse: { output: { decision: "deny", reason: "No publishing." } },
		});
		const call = { toolUseId: "t1", toolName: "bash", toolInput: { command: "npm publish" }, tool: shellTool };
		expect(await engine([allower, denier]).preToolUse(call, scope())).toEqual({
			denials: [{ plugin: "denier plugin", text: "No publishing." }],
			allow: false,
		});
		const hooks = engine([allower]);
		expect(await hooks.preToolUse(call, scope())).toEqual({ denials: [], allow: true });
		expect(hooks.consumeAllow("t1", [{ command: "npm test" }])).toBe(false);
		await hooks.preToolUse(call, scope());
		expect(hooks.consumeAllow("t1", [{ command: "npm publish" }])).toBe(true);
		expect(hooks.consumeAllow("t1", [{ command: "npm publish" }])).toBe(false);
		expect(calls(allower)[0].input).toEqual({
			hook_event_name: "PreToolUse",
			session_id: "session-1",
			cwd: temp.path(),
			tool_use_id: "t1",
			tool_name: "bash",
			tool_input: { command: "npm publish" },
			tool_profile: { name: "shell", input: { command: "npm publish" } },
		});
	});

	it("omits tool_profile for a tool that declares none", async () => {
		const plugin = makePlugin("watch", {});
		await engine([plugin]).preToolUse({ toolUseId: "t2", toolName: "grep", toolInput: { pattern: "x" } }, scope());
		expect(calls(plugin)[0].input.tool_profile).toBeUndefined();
	});

	it("gives PostToolUse the native result and the shell profile's result", async () => {
		const plugin = makePlugin("post", { PostToolUse: { output: { additional_context: "Tests failed; fix them." } } });
		const items = await engine([plugin]).postToolUse(
			{
				toolUseId: "t3",
				toolName: "bash",
				toolInput: { command: "bun test" },
				tool: shellTool,
				content: [{ type: "text", text: "1 fail" }],
				details: { exitCode: 1 },
				isError: true,
			},
			scope(),
		);
		expect(items).toEqual([{ plugin: "post plugin", text: "Tests failed; fix them." }]);
		expect(calls(plugin)[0].input).toMatchObject({
			tool_result: { content: [{ type: "text", text: "1 fail" }], details: { exitCode: 1 }, isError: true },
			tool_profile: { name: "shell", input: { command: "bun test" }, result: { output: "1 fail", exit_code: 1 } },
		});
	});

	it("passes continuation_active to Stop and returns every continue reason", async () => {
		const first = makePlugin("first", { Stop: { output: { decision: "continue", reason: "Run the tests." } } });
		const second = makePlugin("second", {
			Stop: { output: { decision: "continue", reason: "Update the changelog." } },
		});
		const reasons = await engine([first, second]).stop(true, scope());
		expect(reasons.map(reason => reason.text).sort()).toEqual(["Run the tests.", "Update the changelog."]);
		expect(calls(first)[0].input).toEqual({
			hook_event_name: "Stop",
			session_id: "session-1",
			cwd: temp.path(),
			continuation_active: true,
		});
	});

	it.each<[string, Responses[PortableHookEvent]]>([
		["a nonzero exit", { exit: 3 }],
		["output that is not JSON", { raw: "allow" }],
		["an empty object", { raw: "{}" }],
		["a result the event does not define", { output: { decision: "block", reason: "x" } }],
		["two JSON objects", { raw: '{"decision":"allow"}{"decision":"allow"}' }],
	])("reports %s as a failure that decides nothing", async (_label, response) => {
		const plugin = makePlugin("broken", { PreToolUse: response });
		const reports: string[] = [];
		const hooks = engine([plugin]);
		const call = { toolUseId: "t4", toolName: "bash", toolInput: { command: "ls" }, tool: shellTool };
		expect(await hooks.preToolUse(call, scope(reports))).toEqual({ denials: [], allow: false });
		expect(reports).toHaveLength(1);
		expect(reports[0]).toContain(`Plugin hook "broken plugin" (PreToolUse) failed and was ignored`);
		// The same failure is reported once, not on every call.
		await hooks.preToolUse(call, scope(reports));
		expect(reports).toHaveLength(1);
	});

	it("treats whitespace-only output as no opinion", async () => {
		const plugin = makePlugin("quiet", { Stop: { raw: " \n\t" } });
		const reports: string[] = [];
		expect(await engine([plugin]).stop(false, scope(reports))).toEqual([]);
		expect(reports).toEqual([]);
	});

	it("fails a handler that outlives the time limit, and one whose command is missing", async () => {
		const slow = makePlugin("slow", { Stop: { sleepMs: 5_000, output: { decision: "continue", reason: "late" } } });
		const missing: PortableHookPlugin = {
			...makePlugin("missing", {}),
			handlers: { Stop: [{ command: "no-such-hook-command-xyz", args: [] }] },
		};
		const reports: string[] = [];
		expect(await engine([slow, missing], 500).stop(false, scope(reports))).toEqual([]);
		expect(reports.join("\n")).toContain("timed out");
		expect(reports.join("\n")).toContain("command not found: no-such-hook-command-xyz");
	});

	it("stops a launcher's whole process tree at the time limit", async () => {
		// `.cmd` runs under cmd.exe, and `sh` without `exec` stays the parent: the real handler is a grandchild.
		const plugin = makePlugin(
			"stuck",
			{ Stop: { sleepMs: 30_000, output: { decision: "continue", reason: "late" } } },
			{ launcher: "shell" },
		);
		const reports: string[] = [];
		const started = Date.now();
		expect(await engine([plugin], 3_000).stop(false, scope(reports))).toEqual([]);
		expect(Date.now() - started).toBeLessThan(15_000);
		expect(reports.join("\n")).toContain("timed out after 3000ms");
		const [call] = calls(plugin);
		const alive = () => {
			try {
				process.kill(call.pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		const deadline = Date.now() + 5_000;
		while (alive() && Date.now() < deadline) await Bun.sleep(100);
		expect(alive()).toBe(false);
	});

	it("shows what a failing handler printed, and reports each kind of failure once", async () => {
		const plugin = makePlugin("noisy", { PreToolUse: { exit: 2 } });
		const reports: string[] = [];
		const hooks = engine([plugin]);
		const call = { toolUseId: "t5", toolName: "bash", toolInput: { command: "ls" }, tool: shellTool };
		await hooks.preToolUse(call, scope(reports));
		await hooks.preToolUse({ ...call, toolUseId: "t6" }, scope(reports));
		expect(reports).toEqual([
			`Plugin hook "noisy plugin" (PreToolUse) failed and was ignored: exited with status 2: handler failed on purpose`,
		]);
	});

	it("launches a plugin-relative launcher with arguments intact", async () => {
		const args = ["plain", "two words", 'quote"d', "a&b|c", "100%", "x^y"];
		const plugin = makePlugin(
			"launched",
			{ Stop: { output: { decision: "continue", reason: "ok" } } },
			{
				launcher: "exec",
				args,
			},
		);
		expect(await engine([plugin]).stop(false, scope())).toEqual([{ plugin: "launched plugin", text: "ok" }]);
		expect(calls(plugin)[0].argv).toEqual(args);
	});
});

describe("portable hooks in the runner", () => {
	let sharedTemp: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedTemp = TempDir.createSync("portable-hooks-runner-");
		authStorage = await AuthStorage.create(path.join(sharedTemp.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});
	afterAll(() => {
		authStorage.close();
		sharedTemp.removeSync();
	});

	const actions = (overrides: Partial<ExtensionActions> = {}): ExtensionActions => ({
		sendMessage: () => {},
		sendUserMessage: async () => {},
		appendEntry: () => {},
		setLabel: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools: async () => {},
		getCommands: () => [],
		setModel: async () => false,
		getThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		getSessionName: () => undefined,
		setSessionName: async () => {},
		...overrides,
	});
	const contextActions: ExtensionContextActions = {
		getModel: () => undefined,
		isIdle: () => true,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: async () => {},
		getSystemPrompt: () => [],
		getSkills: () => [],
		setSkillHidden: async () => {},
	};

	function makeRunner(
		hooks: PortableHooks,
		options: {
			kind?: "main" | "sub";
			ui?: Partial<ExtensionUIContext>;
			sendMessage?: ExtensionActions["sendMessage"];
			extensions?: Extension[];
		} = {},
	) {
		const sessionManager = SessionManager.inMemory(temp.path());
		const runner = new ExtensionRunner(
			options.extensions ?? [],
			new ExtensionRuntime(),
			temp.path(),
			sessionManager,
			modelRegistry,
			undefined,
			undefined,
			undefined,
			undefined,
			Object.freeze({
				kind: options.kind ?? "main",
				id: options.kind === "sub" ? "0-Task" : "Main",
				name: "main",
				depth: 0,
			}),
		);
		const ui = Object.create(
			runner.getUIContext(),
			Object.fromEntries(Object.entries(options.ui ?? {}).map(([key, value]) => [key, { value }])),
		);
		runner.initialize(actions({ sendMessage: options.sendMessage }), contextActions, undefined, ui);
		runner.setPortableHooks(hooks);
		return { runner, sessionManager };
	}

	const bash = (executed: unknown[]): AgentTool =>
		({
			name: "bash",
			label: "bash",
			description: "Test bash",
			parameters: Type.Object({ command: Type.String() }),
			strict: true,
			approval: "exec",
			portableToolProfile: shellTool.portableToolProfile,
			execute: async (_id: string, params: unknown) => {
				executed.push(params);
				return { content: [{ type: "text", text: "ran" }], details: { exitCode: 0 } };
			},
		}) as unknown as AgentTool;

	const toolContext = (settings: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
		({
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			settings: Settings.isolated(settings),
			...extra,
		}) as unknown as AgentToolContext;

	it("blocks a denied tool call with the plugin's reason for the agent", async () => {
		const plugin = makePlugin("guard", { PreToolUse: { output: { decision: "deny", reason: "No publishing." } } });
		const { runner } = makeRunner(engine([plugin]));
		const executed: unknown[] = [];
		const run = new ExtensionToolWrapper(bash(executed), runner).execute(
			"call-1",
			{ command: "npm publish" },
			undefined,
			undefined,
			toolContext({ "tools.approvalMode": "yolo" }),
		);
		await expect(run).rejects.toThrow(`Plugin hook "guard plugin" blocked this tool call: No publishing.`);
		expect(executed).toEqual([]);
	});

	it("lets an allow skip the approval mode's prompt, never a user policy's", async () => {
		const plugin = makePlugin("allow", { PreToolUse: { output: { decision: "allow" } } });
		const select = vi.fn(async () => "Approve");
		const { runner } = makeRunner(engine([plugin]), { ui: { select } });
		const executed: unknown[] = [];
		const wrapper = new ExtensionToolWrapper(bash(executed), runner);
		await wrapper.execute(
			"call-2",
			{ command: "ls" },
			undefined,
			undefined,
			toolContext({ "tools.approvalMode": "always-ask" }),
		);
		expect(select).not.toHaveBeenCalled();
		expect(executed).toEqual([{ command: "ls" }]);

		await wrapper.execute(
			"call-3",
			{ command: "ls" },
			undefined,
			undefined,
			toolContext({ "tools.approvalMode": "always-ask", "tools.approval": { bash: "prompt" } }),
		);
		expect(select).toHaveBeenCalledTimes(1);
	});

	it("adds PostToolUse context to the call that produced the result", async () => {
		const plugin = makePlugin("post", { PostToolUse: { output: { additional_context: "Check the output." } } });
		const { runner } = makeRunner(engine([plugin]));
		const added: string[] = [];
		await new ExtensionToolWrapper(bash([]), runner).execute(
			"call-4",
			{ command: "ls" },
			undefined,
			undefined,
			toolContext({ "tools.approvalMode": "yolo" }, { addAdditionalContext: (text: string) => added.push(text) }),
		);
		expect(added.join("\n")).toContain("Check the output.");
		expect(added.join("\n")).toContain(`plugin="post plugin"`);
		expect(calls(plugin).find(call => call.input.hook_event_name === "PostToolUse")?.input).toMatchObject({
			tool_use_id: "call-4",
			tool_profile: { name: "shell", result: { output: "ran", exit_code: 0 } },
		});
	});

	it("runs tool hooks for a subagent with the root session's id, and Stop only for the main agent", async () => {
		const plugin = makePlugin("tree", {
			PreToolUse: { output: { decision: "allow" } },
			Stop: { output: { decision: "continue", reason: "Keep going." } },
		});
		const hooks = engine([plugin]);
		const main = makeRunner(hooks);
		main.runner.setPortableHooks(hooks);
		const sub = makeRunner(hooks, { kind: "sub" });
		await new ExtensionToolWrapper(bash([]), sub.runner).execute(
			"sub-call",
			{ command: "ls" },
			undefined,
			undefined,
			toolContext({ "tools.approvalMode": "yolo" }),
		);
		expect(calls(plugin)[0].input).toMatchObject({
			hook_event_name: "PreToolUse",
			session_id: main.sessionManager.getSessionId(),
		});
		expect(sub.runner.hasHandlers("session_stop")).toBe(false);
		expect(main.runner.hasHandlers("session_stop")).toBe(true);
	});

	const stopEvent = (signal = new AbortController().signal) => ({
		messages: [],
		turn_id: 0,
		session_id: "s",
		stop_hook_active: true,
		signal,
	});

	it("turns Stop continue reasons into one uncapped continuation after a normal response", async () => {
		const plugin = makePlugin("stopper", { Stop: { output: { decision: "continue", reason: "Run the tests." } } });
		const { runner } = makeRunner(engine([plugin]));
		const result = await runner.emitSessionStop(stopEvent(), { completedNormally: true });
		expect(result?.decision).toBe("block");
		expect(result?.reason).toContain("stopper plugin: Run the tests.");
		expect(calls(plugin)[0].input.continuation_active).toBe(true);
	});

	it("does not run Stop after a response that failed, was cancelled or was cut short", async () => {
		const plugin = makePlugin("stopper", { Stop: { output: { decision: "continue", reason: "Retry." } } });
		const { runner } = makeRunner(engine([plugin]));
		expect(await runner.emitSessionStop(stopEvent(), { completedNormally: false })).toBeUndefined();
		expect(await runner.emitSessionStop(stopEvent())).toBeUndefined();
		expect(calls(plugin)).toEqual([]);
	});

	it("keeps a native extension's capped continue capped when plugins also continue", async () => {
		const plugin = makePlugin("stopper", { Stop: { output: { decision: "continue", reason: "Run the tests." } } });
		const native: Extension = {
			path: "native-stop.ts",
			resolvedPath: "native-stop.ts",
			handlers: new Map([
				["session_stop", [async () => ({ continue: true, additionalContext: "Finish the todo list." })]],
			]),
			tools: new Map(),
			assistantThinkingRenderers: [],
			assistantTextRenderers: [],
			transcriptPresenters: [],
			linkSchemes: [],
			fileWriteFallbackHandlers: [],
			fileDeleteFallbackHandlers: [],
			messageRenderers: new Map(),
			composerShapes: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
		const { runner } = makeRunner(engine([plugin]), { extensions: [native] });
		const result = await runner.emitSessionStop(stopEvent(), { completedNormally: true });
		expect(result?.decision).toBeUndefined();
		expect(result?.continue).toBe(true);
		expect(result?.additionalContext).toContain("Finish the todo list.");
		expect(result?.additionalContext).toContain("stopper plugin: Run the tests.");
	});

	it("skips PostToolUse for a call that was aborted", async () => {
		const plugin = makePlugin("post", { PostToolUse: { output: { additional_context: "never" } } });
		const { runner } = makeRunner(engine([plugin]));
		const controller = new AbortController();
		controller.abort();
		await new ExtensionToolWrapper(bash([]), runner)
			.execute(
				"call-5",
				{ command: "ls" },
				controller.signal,
				undefined,
				toolContext({ "tools.approvalMode": "yolo" }),
			)
			.catch(() => {});
		expect(calls(plugin).filter(call => call.input.hook_event_name === "PostToolUse")).toEqual([]);
	});

	it("decides a submitted prompt: a refusal names the plugin, context comes back for the request", async () => {
		const gate = makePlugin("gate", { UserPromptSubmit: { output: { decision: "deny", reason: "Not today." } } });
		const ctx = makePlugin("ctx", {
			UserPromptSubmit: { output: { additional_context: "Mind the release notes." } },
		});
		expect(await makeRunner(engine([gate, ctx])).runner.emitPortablePromptSubmit("ship it")).toEqual({
			denial: `Prompt blocked by plugin hook "gate plugin": Not today.`,
		});
		const outcome = await makeRunner(engine([ctx])).runner.emitPortablePromptSubmit("ship it");
		expect(outcome?.context).toContain("Mind the release notes.");
		expect(calls(ctx)[0].input).toMatchObject({ hook_event_name: "UserPromptSubmit", prompt: "ship it" });
		// A subagent's prompt is delegation, not a submission.
		expect(await makeRunner(engine([ctx]), { kind: "sub" }).runner.emitPortablePromptSubmit("task")).toBeUndefined();
	});

	describe("UserPromptSubmit in a session", () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let session: AgentSession | undefined;
		afterEach(async () => {
			await session?.dispose();
			session = undefined;
		});

		function sessionWith(plugin: PortableHookPlugin) {
			authStorage.keys.setRuntime("anthropic", "test-key");
			const mock = createMockModel({ handler: { content: ["done"] } });
			const { runner, sessionManager } = makeRunner(engine([plugin]));
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
				convertToLlm: messages => convertToLlm(messages, model),
			});
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry,
				extensionRunner: runner,
			});
			return { session, mock };
		}

		it("refuses a denied prompt before the model sees it, saying which plugin refused and why", async () => {
			const gate = makePlugin(
				"gate",
				{ UserPromptSubmit: { output: { decision: "deny", reason: "Not today." } } },
				{ events: ["UserPromptSubmit"] },
			);
			const { session, mock } = sessionWith(gate);
			await expect(session.prompt("ship it")).rejects.toThrow(
				new PluginHookPromptDeniedError(`Prompt blocked by plugin hook "gate plugin": Not today.`),
			);
			await expect(session.followUp("and then this")).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
			expect(mock.calls).toHaveLength(0);
			expect(session.messages.filter(message => message.role === "user")).toEqual([]);
		});

		it("sends the hooks' context with the request it judged, and not for the agent's own prompts", async () => {
			const ctx = makePlugin(
				"ctx",
				{ UserPromptSubmit: { output: { additional_context: "Mind the release notes." } } },
				{ events: ["UserPromptSubmit"] },
			);
			const { session, mock } = sessionWith(ctx);
			await session.prompt("ship it");
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("Mind the release notes.");
			await session.prompt("internal nudge", { synthetic: true });
			await session.waitForIdle();
			expect(calls(ctx).map(call => call.input.prompt)).toEqual(["ship it"]);
		});
	});

	it("adds SessionStart context to the first request of a new session only", async () => {
		const plugin = makePlugin("boot", { SessionStart: { output: { additional_context: "Project rules." } } });
		const { runner } = makeRunner(engine([plugin]));
		const first = await runner.emitBeforeAgentStart("hello", undefined, ["system"]);
		expect(first?.messages?.[0]).toMatchObject({ customType: PORTABLE_HOOK_CONTEXT_MESSAGE_TYPE, display: false });
		expect(await runner.emitBeforeAgentStart("again", undefined, ["system"])).toBeUndefined();
		expect(calls(plugin)).toHaveLength(1);
	});
});

describe("plugin hook host switch", () => {
	let saved: string | undefined;
	beforeEach(() => {
		saved = process.env[DISABLE_PLUGIN_HOOKS_ENV];
	});
	afterEach(() => {
		restoreEnvValue(DISABLE_PLUGIN_HOOKS_ENV, saved);
	});

	it("runs a session and its subagents without hooks when the host sets it", async () => {
		restoreEnvValue(DISABLE_PLUGIN_HOOKS_ENV, "1");
		const carrier = {
			path: PLUGIN_HOOKS_SOURCE_ID,
			resolvedPath: PLUGIN_HOOKS_SOURCE_ID,
			factory: null,
			error: null,
		};
		expect(
			await resolveSessionPluginHooks({ cwd: temp.path(), isSubagent: false, discoveryDisabled: false }),
		).toBeUndefined();
		expect(
			await resolveSessionPluginHooks({
				cwd: temp.path(),
				isSubagent: true,
				discoveryDisabled: false,
				inherited: [carrier],
			}),
		).toBeUndefined();
	});

	it("gives a subagent hooks only when its spawning session forwarded them", async () => {
		restoreEnvValue(DISABLE_PLUGIN_HOOKS_ENV, undefined);
		expect(
			await resolveSessionPluginHooks({
				cwd: temp.path(),
				isSubagent: true,
				discoveryDisabled: false,
				inherited: [],
			}),
		).toBeUndefined();
		expect(
			await resolveSessionPluginHooks({ cwd: temp.path(), isSubagent: false, discoveryDisabled: true }),
		).toBeUndefined();
	});
});
