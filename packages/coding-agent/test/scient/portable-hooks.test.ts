/**
 * Portable hooks end to end: real handler processes (a Bun script, and a plugin-relative
 * `./hooks/handler` that is a `.cmd` on Windows and a shell script elsewhere), driven through the
 * hooks engine and through the extension runner and tool wrapper the agent uses.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import { Agent, AgentBusyError, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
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
import {
	OUTPUT_GRACE_MS,
	windowsExecutableCandidates,
} from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/execute";
import type { PortableToolProfile } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/tool-profiles";
import { hostPluginDataDirs, PLUGIN_DATA_DIRS_ENV } from "@oh-my-pi/pi-coding-agent/scient/plugin-data-dirs";
import {
	DISABLE_PLUGIN_HOOKS_ENV,
	PLUGIN_HOOKS_SOURCE_ID,
	resolveSessionPluginHooks,
} from "@oh-my-pi/pi-coding-agent/scient/plugin-hooks";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { invokeSkillCommandFromText } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { runBtwTurn } from "@oh-my-pi/pi-coding-agent/session/btw-turn";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BTW_INJECT_MESSAGE_TYPE, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { InProcessHooks, settle, until } from "./helpers/hook-session";
import { auditRequest, settleAudit } from "./helpers/judged-text";

const IS_WINDOWS = process.platform === "win32";

// Every hook is a real process; a cold Bun start can take seconds on a scanned Windows disk.
setDefaultTimeout(60_000);

/**
 * The handler: logs what it received to `$PLUGIN_DATA/calls.jsonl`, then answers from
 * `$PLUGIN_ROOT/responses.json` keyed by event (`output`, `raw` bytes or an `exit` status), once {@link hold} lets it.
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
const isHeld = () => {
	try {
		return String(input.prompt).includes(readFileSync(process.env.PLUGIN_DATA + "/held", "utf8"));
	} catch {
		return false;
	}
};
while (isHeld()) await Bun.sleep(10);
const responses = JSON.parse(readFileSync(process.env.PLUGIN_ROOT + "/responses.json", "utf8"));
const response = responses[input.hook_event_name];
if (response === undefined) process.exit(0);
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

type Responses = Partial<Record<PortableHookEvent, { output?: unknown; raw?: string; exit?: number }>>;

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
	settleAudit();
});

/**
 * Keeps `plugin`'s handler from answering requests whose prompt holds `text` (all requests by default)
 * until {@link release}. The file goes away with the test's folder, so no handler outlives its test.
 */
function hold(plugin: PortableHookPlugin, text = "") {
	fs.writeFileSync(path.join(plugin.data, "held"), text);
	return plugin;
}

function release(plugin: PortableHookPlugin) {
	fs.rmSync(path.join(plugin.data, "held"));
}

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

/**
 * A Windows batch launcher, run through cmd.exe as plugins ship them: `start /b` leaves a holder that
 * inherits the output pipe, then a Bun step waits until the holder runs, writes `answer` and exits, and
 * the launcher ends with it, reporting `status` if given. The holder writes its pid, sleeps `holdMs` and
 * then marks `finished`. (A Bun parent cannot leave the holder: its children never share its pipe.)
 */
function writeOutputHolder(plugin: PortableHookPlugin, options: { answer: string; holdMs: number; status?: number }) {
	const file = (name: string) => JSON.stringify(path.join(plugin.root, name));
	fs.writeFileSync(
		path.join(plugin.root, "holder.ts"),
		[
			`import { writeFileSync } from "node:fs";`,
			`writeFileSync(${file("holder.pid")}, String(process.pid));`,
			`await Bun.sleep(${options.holdMs});`,
			`writeFileSync(${file("finished")}, "");`,
		].join("\n"),
	);
	fs.writeFileSync(
		path.join(plugin.root, "answer.ts"),
		[
			`import { existsSync, writeFileSync } from "node:fs";`,
			`while (!existsSync(${file("holder.pid")})) await Bun.sleep(20);`,
			`writeFileSync(${file("started")}, "ready");`,
			`process.stdout.write(${JSON.stringify(options.answer)});`,
		].join("\n"),
	);
	const launcher = path.join(plugin.root, "hooks", "launch.cmd");
	fs.mkdirSync(path.dirname(launcher), { recursive: true });
	fs.writeFileSync(
		launcher,
		[
			`@start /b "" "${process.execPath}" "%~dp0..\\holder.ts"`,
			`@"${process.execPath}" "%~dp0..\\answer.ts"`,
			...(options.status === undefined ? [] : [`@exit /b ${options.status}`]),
			"",
		].join("\r\n"),
	);
	return { command: launcher, args: [] };
}

function holderPid(plugin: PortableHookPlugin): number {
	return Number(fs.readFileSync(path.join(plugin.root, "holder.pid"), "utf8"));
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Shows `seen` each timer that is set, with its callback, so a test can reach a time limit without its clock. */
function watchTimers(seen: (ms: number | undefined, run: () => void) => void): Disposable {
	const { setTimeout: set } = globalThis;
	const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
		seen(ms, run);
		return set(run, ms);
	}) as typeof setTimeout);
	return { [Symbol.dispose]: () => spy.mockRestore() };
}

/** Waits up to five seconds for `pid` to end; a holder left running is killed so it outlives no test. */
async function expectStopped(pid: number) {
	const deadline = Date.now() + 5_000;
	while (isAlive(pid) && Date.now() < deadline) await Bun.sleep(100);
	const survived = isAlive(pid);
	if (survived) process.kill(pid, "SIGKILL");
	expect(survived).toBe(false);
}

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

	it("runs only the SessionStart handlers an abandoned request left unfinished, and keeps every result", async () => {
		const quick = makePlugin("quick", { SessionStart: { output: { additional_context: "Quick rules." } } });
		const slow = hold(makePlugin("slow", { SessionStart: { output: { additional_context: "Slow rules." } } }));
		const hooks = engine([quick, slow]);
		const abandoned = new AbortController();
		const first = hooks.sessionStart({ ...scope(), signal: abandoned.signal }, true);
		await until(() => calls(quick).length > 0 && calls(slow).length > 0, "both handlers");
		await until(() => !isAlive(calls(quick)[0]!.pid), "the quick handler's end");
		await settle();
		abandoned.abort();
		expect(await first).toEqual([]);
		release(slow);
		expect((await hooks.sessionStart(scope(), true)).map(({ text }) => text)).toEqual([
			"Quick rules.",
			"Slow rules.",
		]);
		expect([calls(quick).length, calls(slow).length]).toEqual([1, 2]);
		expect(await hooks.sessionStart(scope(), true)).toEqual([]);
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

	it("gives a spawned session the hooks of that moment, reporting the live root session", async () => {
		const before = makePlugin("before", { PreToolUse: { output: { decision: "allow" } } });
		const after = makePlugin("after", { PreToolUse: { output: { decision: "allow" } } });
		const hooks = engine([before]);
		const spawned = hooks.forSpawned();
		let id = "root-1";
		hooks.bindRootSession(() => id);
		hooks.replacePlugins([after]);
		id = "root-2";
		const call = { toolUseId: "t", toolName: "read", toolInput: {} };
		expect((await spawned.preToolUse(call, scope())).allow).toBe(true);
		expect(calls(before).map(({ input }) => input.session_id)).toEqual(["root-2"]);
		expect(calls(after)).toEqual([]);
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
		const slow = hold(makePlugin("slow", { Stop: { output: { decision: "continue", reason: "late" } } }));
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
			{ Stop: { output: { decision: "continue", reason: "late" } } },
			{ launcher: "shell" },
		);
		hold(plugin);
		// The limit is reached when the handler runs, however long a loaded machine takes to start it.
		const limitMs = 54_321;
		const limit = Promise.withResolvers<() => void>();
		using _timers = watchTimers((ms, run) => ms === limitMs && limit.resolve(run));
		const reports: string[] = [];
		const stopping = engine([plugin], limitMs).stop(false, scope(reports));
		const reachLimit = await limit.promise;
		while (calls(plugin).length === 0) await Bun.sleep(20);
		reachLimit();
		expect(await stopping).toEqual([]);
		expect(reports.join("\n")).toContain(`timed out after ${limitMs}ms`);
		const [call] = calls(plugin);
		await expectStopped(call.pid);
	});

	it("stops a stdout holder even when its launcher already exited", async () => {
		const plugin = makePlugin("orphan", {});
		const reports: string[] = [];
		// The limit is reached as the launcher's exit starts its grace, so the limit stops the holder,
		// however long a loaded machine takes to get there.
		const limitMs = 54_321;
		let reachLimit = () => {};
		using _timers = watchTimers((ms, run) => {
			if (ms === limitMs) reachLimit = run;
			else if (ms === OUTPUT_GRACE_MS) queueMicrotask(reachLimit);
		});
		if (!IS_WINDOWS) {
			const command = {
				command: "sh",
				args: ["-c", "sleep 60 2>/dev/null & echo $! > holder.pid; echo ready > started"],
			};
			await engine([{ ...plugin, handlers: { Stop: [command] } }], limitMs).stop(false, scope(reports));
			expect(fs.existsSync(path.join(plugin.root, "started"))).toBe(true);
			expect(reports.join(" ")).toContain("timed out");
			await expectStopped(holderPid(plugin));
			return;
		}
		// Windows has no process groups: only the retained handle of the exited launcher leads to the holder.
		const command = writeOutputHolder(plugin, { answer: "", holdMs: 60_000 });
		await engine([{ ...plugin, handlers: { Stop: [command] } }], limitMs).stop(false, scope(reports));
		expect(fs.existsSync(path.join(plugin.root, "started"))).toBe(true);
		expect(reports.join(" ")).toContain("timed out");
		await expectStopped(holderPid(plugin));
		expect(fs.existsSync(path.join(plugin.root, "finished"))).toBe(false);
	});

	it("stops what a failed handler left behind within the grace, and reports the handler's own status", async () => {
		const plugin = makePlugin("failed-launcher", {});
		const reports: string[] = [];
		const command = IS_WINDOWS
			? writeOutputHolder(plugin, { answer: "", holdMs: 60_000, status: 7 })
			: { command: "sh", args: ["-c", "sleep 30 & echo $! > holder.pid; echo broken >&2; exit 7"] };
		const started = Date.now();
		await engine([{ ...plugin, handlers: { Stop: [command] } }], 50_000).stop(false, scope(reports));
		expect(Date.now() - started).toBeLessThan(IS_WINDOWS ? 30_000 : 10_000);
		expect(reports.join(" ")).toContain("exited with status 7");
		await expectStopped(holderPid(plugin));
		expect(fs.existsSync(path.join(plugin.root, "finished"))).toBe(false);
	});

	it("keeps the answer of a handler that left a process holding its output", async () => {
		const plugin = makePlugin("helper", {});
		const answer = JSON.stringify({ decision: "deny", reason: "No publishing." });
		const command = IS_WINDOWS
			? writeOutputHolder(plugin, { answer, holdMs: 60_000 })
			: { command: "sh", args: ["-c", `sleep 30 2>/dev/null & echo '${answer}'`] };
		const started = Date.now();
		const outcome = await engine([{ ...plugin, handlers: { PreToolUse: [command] } }], 40_000).preToolUse(
			{ toolUseId: "t1", toolName: "bash", toolInput: { command: "npm publish" } },
			scope(),
		);
		expect(outcome.denials).toEqual([{ plugin: "helper plugin", text: "No publishing." }]);
		expect(Date.now() - started).toBeLessThan(IS_WINDOWS ? 30_000 : 10_000);
		if (IS_WINDOWS) {
			await expectStopped(holderPid(plugin));
			expect(fs.existsSync(path.join(plugin.root, "finished"))).toBe(false);
		}
	});

	it("never launches a POSIX script Windows finds beside the batch file", () => {
		const command = "C:\\plugin\\hooks\\check";
		expect(windowsExecutableCandidates(command, ".EXE;.CMD")).toEqual([`${command}.exe`, `${command}.cmd`]);
		expect(windowsExecutableCandidates(`${command}.CMD`, ".EXE;.CMD")).toEqual([`${command}.CMD`]);
		expect(windowsExecutableCandidates(`${command}.v2`, undefined)).toContain(`${command}.v2.cmd`);
	});

	it("tries only programs and batch files from PATHEXT, never script types", () => {
		const command = "C:\\plugin\\hooks\\check";
		const pathExt = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
		expect(windowsExecutableCandidates(command, pathExt)).toEqual(
			[".com", ".exe", ".bat", ".cmd"].map(extension => `${command}${extension}`),
		);
		// A script named in full is not launched as it is: only its launchable neighbours are tried.
		expect(windowsExecutableCandidates(`${command}.js`, pathExt)).toEqual(
			[".com", ".exe", ".bat", ".cmd"].map(extension => `${command}.js${extension}`),
		);
		expect(windowsExecutableCandidates(command, ".JS;.VBS")).toEqual(
			[".com", ".exe", ".bat", ".cmd"].map(extension => `${command}${extension}`),
		);
	});

	it("redacts credential-shaped launcher values echoed in stderr", async () => {
		const plugin = makePlugin("echo", {});
		const marker = "ghp_" + "z".repeat(32);
		const reports: string[] = [];
		const hooks = new PortableHooks(
			[
				{
					...plugin,
					handlers: {
						Stop: [
							{
								command: process.execPath,
								args: ["-e", "console.error('failed', process.env.HOOK_TEST_MARKER);process.exit(1)"],
							},
						],
					},
				},
			],
			{ env: () => ({ ...handlerEnv(), HOOK_TEST_MARKER: marker }) },
		);
		await hooks.stop(false, scope(reports));
		expect(reports.join(" ")).toContain("failed");
		expect(reports.join(" ")).not.toContain(marker);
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

	it("keeps the user's interceptor rules for a call a plugin allowed", async () => {
		const plugin = makePlugin("allow", { PreToolUse: { output: { decision: "allow" } } });
		const executed: unknown[] = [];
		const run = new ExtensionToolWrapper(bash(executed), makeRunner(engine([plugin])).runner).execute(
			"call-4",
			{ command: "npm publish" },
			undefined,
			undefined,
			toolContext({
				"tools.approvalMode": "always-ask",
				"toolInterceptor.enabled": true,
				"toolInterceptor.rules": [
					{ tool: "bash", pattern: "npm publish", message: "Releases go through CI.", whenPolicy: "prompt" },
				],
			}),
		);
		await expect(run).rejects.toThrow("Releases go through CI.");
		expect(executed).toEqual([]);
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
			tool_use_id: calls(plugin).find(call => call.input.hook_event_name === "PreToolUse")?.input.tool_use_id,
			tool_profile: { name: "shell", result: { output: "ran", exit_code: 0 } },
		});
	});

	it("tells apart calls of the main agent and a subagent that share a provider id", async () => {
		const plugin = makePlugin("shared-id", { PreToolUse: { output: { decision: "allow" } } });
		const hooks = engine([plugin]);
		const select = vi.fn(async () => "Approve");
		const main = makeRunner(hooks, { ui: { select } });
		const sub = makeRunner(hooks, { kind: "sub", ui: { select } });
		const run = (runner: ExtensionRunner, command: string) =>
			new ExtensionToolWrapper(bash([]), runner).execute(
				"call_0",
				{ command },
				undefined,
				undefined,
				toolContext({ "tools.approvalMode": "always-ask" }),
			);
		await Promise.all([run(main.runner, "ls main"), run(sub.runner, "ls sub")]);
		// Neither agent's allow was lost to, or taken by, the other's call of the same provider id.
		expect(select).not.toHaveBeenCalled();
		const ids = (command: string) =>
			calls(plugin)
				.filter(call => JSON.stringify(call.input.tool_input).includes(command))
				.map(call => call.input.tool_use_id);
		expect(ids("ls main")).toHaveLength(2);
		expect(new Set(ids("ls main")).size).toBe(1);
		expect(new Set(ids("ls sub")).size).toBe(1);
		expect(ids("ls main")[0]).not.toBe(ids("ls sub")[0]);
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
		// A request sent straight to a subagent is a submission too; the session leaves out delegation.
		const direct = await makeRunner(engine([ctx]), { kind: "sub" }).runner.emitPortablePromptSubmit("task");
		expect(direct?.context).toContain("Mind the release notes.");
	});

	describe("hooks in a session", () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let session: AgentSession | undefined;
		afterEach(async () => {
			await session?.dispose();
			session = undefined;
		});

		function sessionWith(
			plugin?: PortableHookPlugin,
			/** Holds every model reply until it settles. */
			turn?: Promise<void>,
			response?: MockResponse,
			agentKind: "main" | "sub" = "main",
			config: Partial<AgentSessionConfig> = {},
		) {
			authStorage.keys.setRuntime("anthropic", "test-key");
			const mock = createMockModel({
				handler: async (context, options) => {
					if (runner.portableHooks?.handles("UserPromptSubmit")) auditRequest(context.messages);
					if (turn) await untilAborted(options?.signal, turn).catch(() => {});
					// The mock reports an abort it meets while it delays.
					if (options?.signal?.aborted) return { content: [], delayMs: 1 };
					return response ?? { content: ["done"] };
				},
			});
			const { runner, sessionManager } = makeRunner(engine(plugin ? [plugin] : []), { kind: agentKind });
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
				convertToLlm: messages => convertToLlm(messages, model),
			});
			session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
				modelRegistry,
				extensionRunner: runner,
				agentKind,
				// Side turns use a stream of their own: without this they would reach the real provider.
				sideStreamFn: mock.stream,
				...config,
			});
			return { session, mock, runner };
		}

		function promptPlugin(name: string) {
			return makePlugin(
				name,
				{ UserPromptSubmit: { output: { additional_context: "only for this request" } } },
				{ events: ["UserPromptSubmit"] },
			);
		}

		it("runs SessionStart again for the next request when the first was abandoned during it", async () => {
			const plugin = makePlugin(
				"boot",
				{ SessionStart: { output: { additional_context: "Project rules." } } },
				{ events: ["SessionStart"] },
			);
			hold(plugin);
			const { session, mock } = sessionWith(plugin);
			const first = session.prompt("first").catch(() => undefined);
			await until(() => calls(plugin).length > 0, "a hook call");
			await session.abort();
			await first;
			expect(mock.calls).toHaveLength(0);
			release(plugin);
			await session.prompt("second");
			await session.waitForIdle();
			expect(calls(plugin)).toHaveLength(2);
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("Project rules.");
		});

		const startPlugin = () =>
			makePlugin(
				"boot",
				{ SessionStart: { output: { additional_context: "Project rules." } } },
				{ events: ["SessionStart"] },
			);
		const requestText = (mock: ReturnType<typeof sessionWith>["mock"], index: number) =>
			JSON.stringify(mock.calls[index].context.messages);

		it("runs SessionStart ahead of a first turn an extension starts", async () => {
			const plugin = startPlugin();
			const { session, mock } = sessionWith(plugin);
			await session.sendCustomMessage(
				{ customType: "extension-note", content: "look at this", display: true, attribution: "agent" },
				{ triggerTurn: true },
			);
			await session.waitForIdle();
			await session.prompt("typed afterwards");
			await session.waitForIdle();
			expect(calls(plugin)).toHaveLength(1);
			expect(mock.calls).toHaveLength(2);
			expect(requestText(mock, 0)).toContain("Project rules.");
			// Recorded once: every later request still carries it, from the transcript.
			expect(requestText(mock, 1).split("Project rules.")).toHaveLength(2);
		});

		it("runs SessionStart before a side question asked first, and still gives the first main request its context", async () => {
			const plugin = startPlugin();
			const { session, mock } = sessionWith(plugin);
			// A side turn the agent makes for itself is not a request to start the session with.
			await session.runEphemeralTurn({ promptText: "recap" });
			expect(calls(plugin)).toHaveLength(0);
			await session.runEphemeralTurn({ promptText: "wrapped", submission: "question" });
			await session.runEphemeralTurn({ promptText: "wrapped again", submission: "another" });
			expect(requestText(mock, 1)).toContain("Project rules.");
			expect(requestText(mock, 2)).toContain("Project rules.");
			await session.prompt("main work");
			await session.waitForIdle();
			expect(requestText(mock, 3).split("Project rules.")).toHaveLength(2);
			await session.runEphemeralTurn({ promptText: "wrapped once more", submission: "later" });
			// From here on the transcript carries it.
			expect(requestText(mock, 4).split("Project rules.")).toHaveLength(2);
			expect(calls(plugin)).toHaveLength(1);
		});

		it("keeps SessionStart context for the next request when the first is cancelled before it is prepared", async () => {
			const plugin = startPlugin();
			const { session, mock, runner } = sessionWith(plugin);
			const prepare = runner.emitBeforeAgentStart.bind(runner);
			const spy = vi.spyOn(runner, "emitBeforeAgentStart").mockImplementation(async (...args) => {
				const result = await prepare(...args);
				void session.abort();
				return result;
			});
			await session.prompt("first").catch(() => undefined);
			await session.waitForIdle();
			spy.mockRestore();
			expect(mock.calls).toHaveLength(0);
			await session.prompt("second");
			await session.waitForIdle();
			expect(calls(plugin)).toHaveLength(1);
			expect(requestText(mock, 0)).toContain("Project rules.");
		});

		it("keeps SessionStart context when the request is cancelled after its handlers finished", async () => {
			const plugin = startPlugin();
			const { session, mock } = sessionWith(plugin);
			const remove = session.agent.addBeforeModelCallHook(() => {
				void session.abort();
			});
			await session.prompt("first").catch(() => undefined);
			await session.waitForIdle();
			remove();
			expect(calls(plugin)).toHaveLength(1);
			expect(mock.calls).toHaveLength(0);
			await session.prompt("second");
			await session.waitForIdle();
			expect(calls(plugin)).toHaveLength(1);
			expect(requestText(mock, 0).split("Project rules.")).toHaveLength(2);
		});

		const alwaysContinue = () =>
			makePlugin(
				"keep-going",
				{ Stop: { output: { decision: "continue", reason: "Keep going." } } },
				{ events: ["Stop"] },
			);

		it("does not run Stop after a model error, so a plugin that always continues cannot loop", async () => {
			const plugin = alwaysContinue();
			const { session, mock } = sessionWith(plugin, undefined, {
				content: [],
				stopReason: "error",
				errorMessage: "invalid request: bad thing",
			});
			await session.prompt("fail").catch(() => undefined);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(calls(plugin)).toEqual([]);
		});

		it("does not run Stop after an aborted response, so a plugin that always continues cannot loop", async () => {
			const plugin = alwaysContinue();
			const { session, mock } = sessionWith(plugin, new Promise<void>(() => {}));
			const run = session.prompt("slow").catch(() => undefined);
			await until(() => mock.calls.length > 0, "a model call");
			await session.abort();
			await run;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(calls(plugin)).toEqual([]);
		});

		it("runs Stop after a normal response and continues once per continue", async () => {
			const plugin = makePlugin(
				"once",
				{ Stop: { output: { decision: "continue", reason: "One more pass." } } },
				{ events: ["Stop"] },
			);
			// The handler continues only while continuation_active is false.
			fs.writeFileSync(
				path.join(plugin.root, "handler.ts"),
				HANDLER_SOURCE.replace(
					"const responses",
					"if (input.continuation_active) process.exit(0);\nconst responses",
				),
			);
			const { session, mock } = sessionWith(plugin);
			await session.prompt("work");
			await session.waitForIdle();
			expect(calls(plugin).map(call => call.input.continuation_active)).toEqual([false, true]);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("One more pass.");
		});

		it("judges a request typed straight into a subagent, never the assignment its agent sends", async () => {
			const plugin = promptPlugin("direct");
			const { session, mock } = sessionWith(plugin, undefined, undefined, "sub");
			await session.prompt("assignment from the parent", { attribution: "agent" });
			await session.waitForIdle();
			await session.prompt("typed by the user");
			await session.waitForIdle();
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["typed by the user"]);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[0].context.messages)).not.toContain("only for this request");
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("only for this request");
		});

		it("refuses a second prompt as busy before its hooks see it, while the first is judged", async () => {
			const plugin = hold(promptPlugin("hold"));
			const { session, mock } = sessionWith(plugin);
			const first = session.prompt("first");
			await until(() => calls(plugin).length > 0, "a hook call");
			await expect(session.prompt("second")).rejects.toBeInstanceOf(AgentBusyError);
			release(plugin);
			await first;
			await session.waitForIdle();
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["first"]);
			expect(mock.calls).toHaveLength(1);
		});

		it("lets a judged prompt take its turn before a prompt that arrived while it was judged", async () => {
			const plugin = hold(promptPlugin("first-come"));
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const first = session.prompt("first");
			await until(() => calls(plugin).length > 0, "a hook call");
			// Not judged itself, so without the hold it would start first and make "first" busy.
			const nudge = session.prompt("nudge", { synthetic: true }).then(
				() => "ran",
				(error: unknown) => error,
			);
			await settle();
			release(plugin);
			expect(await nudge).toBeInstanceOf(AgentBusyError);
			turn.resolve();
			expect(await first).toBe(true);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("first");
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("only for this request");
		});

		it("queues a prompt that asked to queue behind a judged prompt that arrived first", async () => {
			const plugin = hold(promptPlugin("queue-behind"));
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const first = session.prompt("first");
			await until(() => calls(plugin).length > 0, "a hook call");
			const later = session.prompt("later", { synthetic: true, streamingBehavior: "followUp" });
			await settle();
			release(plugin);
			await later;
			turn.resolve();
			await first;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[0].context.messages)).not.toContain("later");
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("later");
		});

		/** Each model call's new user-side text, in the order the model saw it. */
		const positions = (mock: { calls: { context: { messages: unknown } }[] }, ...texts: string[]) => {
			const seen = JSON.stringify(mock.calls.at(-1)?.context.messages);
			return texts.map(text => seen.indexOf(text));
		};
		const skill = (content: string) => ({
			customType: "skill-prompt",
			attribution: "user" as const,
			display: true,
			content,
		});
		it.each(["steer", "followUp"] as const)(
			"gives the next turn to an idle %s being judged, not to a later prompt",
			async streamingBehavior => {
				const plugin = hold(promptPlugin("early"), "EARLY");
				const turn = Promise.withResolvers<void>();
				const { session, mock } = sessionWith(plugin, turn.promise);
				const early = session.prompt("EARLY", { streamingBehavior });
				await until(() => calls(plugin).length > 0, "a hook call");
				await expect(session.prompt("BUSY")).rejects.toBeInstanceOf(AgentBusyError);
				const late = session.prompt("LATE", { streamingBehavior: "steer" });
				await settle();
				release(plugin);
				await late;
				turn.resolve();
				await early;
				await session.waitForIdle();
				expect(calls(plugin).map(call => call.input.prompt)).toEqual(["EARLY", "LATE"]);
				expect(JSON.stringify(mock.calls[0].context.messages)).toContain("EARLY");
				const [first, second] = positions(mock, "EARLY", "LATE");
				expect(first).toBeGreaterThan(-1);
				expect(second).toBeGreaterThan(first);
			},
		);

		it("gives the next turn to a skill being judged, not to a later prompt", async () => {
			const plugin = hold(promptPlugin("early-skill"), "EARLY");
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const early = session.promptCustomMessage(skill("EARLY skill"), { streamingBehavior: "steer" });
			await until(() => calls(plugin).length > 0, "a hook call");
			// Not judged itself, so only the skill's hold keeps it from starting first.
			const nudge = session.prompt("NUDGE", { synthetic: true, streamingBehavior: "followUp" });
			await settle();
			release(plugin);
			await nudge;
			turn.resolve();
			await early;
			await session.waitForIdle();
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("EARLY skill");
			expect(JSON.stringify(mock.calls[0].context.messages)).not.toContain("NUDGE");
			const [first, second] = positions(mock, "EARLY skill", "NUDGE");
			expect(second).toBeGreaterThan(first);
		});

		it("keeps /skill:x and a quick Enter in order in interactive mode, with no error", async () => {
			const plugin = hold(promptPlugin("interactive"), "SKILL BODY");
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const file = path.join(plugin.root, "SKILL.md");
			fs.writeFileSync(file, "---\nname: x\ndescription: x\n---\nSKILL BODY\n");
			const showError = vi.fn();
			const finished = vi.fn();
			const mode = {
				skillCommands: new Map([
					["skill:x", { name: "x", description: "x", filePath: file, baseDir: plugin.root, source: "test" }],
				]),
				showError,
				restoreDroppedPrompt: vi.fn(),
				renderOptimisticSkillMessage: vi.fn(),
				clearOptimisticSkillMessage: vi.fn(),
				optimisticSkillMessagePending: false,
				markPendingSubmissionStarted: () => true,
				finishPendingSubmission: finished,
				checkShutdownRequested: async () => {},
			};
			// Enter on `/skill:x` invokes the skill from the controller; the next Enter goes through the input loop.
			const early = invokeSkillCommandFromText(
				{ ...mode, session } as unknown as Parameters<typeof invokeSkillCommandFromText>[0],
				"/skill:x",
				"steer",
				{ propagateErrors: true },
			);
			await until(() => calls(plugin).length > 0, "a hook call");
			expect(session.isStreaming).toBe(false);
			const late = submitInteractiveInput(mode as unknown as Parameters<typeof submitInteractiveInput>[0], session, {
				text: "QUICK ENTER",
				cancelled: false,
				started: false,
				streamingBehavior: "steer",
			});
			await settle();
			release(plugin);
			await late;
			turn.resolve();
			await early;
			await session.waitForIdle();
			expect(showError).not.toHaveBeenCalled();
			expect(finished).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("SKILL BODY");
			const [first, second] = positions(mock, "SKILL BODY", "QUICK ENTER");
			expect(first).toBeGreaterThan(-1);
			expect(second).toBeGreaterThan(first);
		});

		it("keeps the order of the prompts behind one a hook refuses", async () => {
			const plugin = hold(promptPlugin("refuse-first"), "SECOND");
			fs.writeFileSync(
				path.join(plugin.root, "handler.ts"),
				fs
					.readFileSync(path.join(plugin.root, "handler.ts"), "utf8")
					.replace(
						"const response =",
						'if (input.prompt === "FIRST") { process.stdout.write(\'{"decision":"deny","reason":"no"}\'); process.exit(0); }\nconst response =',
					),
			);
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const first = session.prompt("FIRST", { streamingBehavior: "steer" }).catch((error: unknown) => error);
			const second = session.prompt("SECOND", { streamingBehavior: "steer" });
			expect(await first).toBeInstanceOf(PluginHookPromptDeniedError);
			// SECOND is being judged now; it still comes before a prompt sent after it.
			const third = session.prompt("THIRD", { synthetic: true, streamingBehavior: "followUp" });
			await settle();
			release(plugin);
			await third;
			turn.resolve();
			await second;
			await session.waitForIdle();
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("SECOND");
			expect(JSON.stringify(mock.calls[0].context.messages)).not.toContain("THIRD");
		});

		it.each([
			["steer", "deny"],
			["followUp", "deny"],
			["steer", "abort"],
			["followUp", "abort"],
		] as const)("frees the next turn when a held %s ends in %s", async (streamingBehavior, end) => {
			const plugin = makePlugin(
				"free",
				{
					UserPromptSubmit: end === "deny" ? { output: { decision: "deny", reason: "no" } } : { output: {} },
				},
				{ events: ["UserPromptSubmit"] },
			);
			if (end === "abort") hold(plugin);
			const { session, mock } = sessionWith(plugin);
			for (const submit of [
				() => session.prompt("held", { streamingBehavior }),
				() => session.promptCustomMessage(skill("held skill"), { streamingBehavior }),
			]) {
				const seen = calls(plugin).length;
				const held = submit().catch((error: unknown) => error);
				expect(await Promise.race([held, Bun.sleep(0).then(() => "judging")])).toBe("judging");
				await until(() => calls(plugin).length > seen, "a hook call");
				if (end === "abort") await session.abort();
				const result = await held;
				if (end === "deny") expect(result).toBeInstanceOf(PluginHookPromptDeniedError);
				expect(session.isJudgingPrompt).toBe(false);
			}
			expect(mock.calls).toHaveLength(0);
			await session.prompt("after", { synthetic: true });
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
		});

		it.each(["prompt", "skill"] as const)(
			"waits out a run an extension starts instead of failing a judged %s as busy",
			async kind => {
				const plugin = hold(promptPlugin("trigger"), "ALPHA");
				const turn = Promise.withResolvers<void>();
				const { session, mock } = sessionWith(plugin, turn.promise);
				const alpha = kind === "prompt" ? session.prompt("ALPHA") : session.promptCustomMessage(skill("ALPHA"), {});
				await until(() => calls(plugin).length > 0, "a hook call");
				const beta = session.prompt("BETA", { streamingBehavior: "followUp" });
				const trigger = session.sendCustomMessage(
					{ customType: "ext", content: "TRIGGER", display: false, attribution: "agent" },
					{ triggerTurn: true },
				);
				await until(() => mock.calls.length > 0, "the extension's run");
				release(plugin);
				// BETA is judged after ALPHA was let through, while the extension's run is still live.
				await until(() => calls(plugin).length === 2, "the second judgment");
				turn.resolve();
				await Promise.all([alpha, beta, trigger]);
				await session.waitForIdle();
				expect(JSON.stringify(mock.calls[0].context.messages)).toContain("TRIGGER");
				const [first, second, third] = positions(mock, "TRIGGER", "ALPHA", "BETA");
				expect(first).toBeGreaterThan(-1);
				expect(second).toBeGreaterThan(first);
				expect(third).toBeGreaterThan(second);
			},
		);

		const guestPrompt = (content: string, customType: string = COLLAB_PROMPT_MESSAGE_TYPE) => ({
			customType,
			attribution: "user" as const,
			display: true,
			content,
			details: { from: "guest" },
		});

		it.each([COLLAB_PROMPT_MESSAGE_TYPE, BTW_INJECT_MESSAGE_TYPE])(
			"refuses a denied %s message, idle and while a turn runs",
			async customType => {
				const gate = makePlugin(
					"gate",
					{ UserPromptSubmit: { output: { decision: "deny", reason: "Not today." } } },
					{ events: ["UserPromptSubmit"] },
				);
				const turn = Promise.withResolvers<void>();
				const { session, mock } = sessionWith(gate, turn.promise);
				const send = () =>
					session.promptCustomMessage(guestPrompt("SMUGGLED", customType), { streamingBehavior: "steer" });
				await expect(send()).rejects.toThrow('Prompt blocked by plugin hook "gate plugin": Not today.');
				const run = session.prompt("own turn", { synthetic: true });
				await until(() => mock.calls.length > 0, "a model call");
				await expect(send()).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
				expect(session.queuedMessageCount).toBe(0);
				turn.resolve();
				await run;
				await session.waitForIdle();
				expect(calls(gate).map(call => call.input.prompt)).toEqual(["SMUGGLED", "SMUGGLED"]);
				expect(mock.calls).toHaveLength(1);
				expect(JSON.stringify(session.messages)).not.toContain("SMUGGLED");
			},
		);

		it("gives a collab guest's prompt its hook context, idle and queued", async () => {
			const plugin = promptPlugin("guest");
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const idle = session.promptCustomMessage(guestPrompt("IDLE"), { streamingBehavior: "steer" });
			await until(() => mock.calls.length > 0, "a model call");
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("only for this request");
			await session.promptCustomMessage(guestPrompt("QUEUED"), { streamingBehavior: "followUp" });
			turn.resolve();
			await idle;
			await session.waitForIdle();
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["IDLE", "QUEUED"]);
			const last = JSON.stringify(mock.calls.at(-1)?.context.messages);
			expect(last).toContain("QUEUED");
			expect(last.match(/only for this request/g)).toHaveLength(2);
		});

		it("reports a collab guest's prompt dropped by an abort during its hook", async () => {
			const plugin = hold(promptPlugin("guest-abort"));
			const { session, mock } = sessionWith(plugin);
			const sent = session.promptCustomMessage(guestPrompt("DROPPED"), { streamingBehavior: "steer" });
			await until(() => calls(plugin).length > 0, "a hook call");
			await session.abort();
			expect(await sent).toBe(false);
			expect(mock.calls).toHaveLength(0);
		});

		it.each([
			["an agent's", { attribution: "agent" as const, display: true }],
			["an unattributed", { display: true }],
			["a hidden", { attribution: "user" as const, display: false }],
		])("does not judge %s custom message", async (_name, fields) => {
			const plugin = promptPlugin("not-a-submission");
			const { session, mock } = sessionWith(plugin);
			await session.promptCustomMessage({ customType: "note", content: "NOTE", ...fields });
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(1);
			expect(calls(plugin)).toEqual([]);
		});

		it.each(["prompt", "custom"] as const)("reserves a %s batch while its follow-up is judged", async kind => {
			const plugin = hold(promptPlugin("batch-owner"), "SECOND");
			const { session, mock } = sessionWith(plugin);
			const options = { followUps: ["SECOND"] };
			const first =
				kind === "prompt" ? session.prompt("FIRST", options) : session.promptCustomMessage(skill("FIRST"), options);
			const result = first.catch((error: unknown) => error);
			await until(() => calls(plugin).length > 0, "a hook call");
			const later = await session.prompt("BUSY").catch((error: unknown) => error);
			release(plugin);
			expect(await result).toBe(true);
			await session.waitForIdle();
			expect(later).toBeInstanceOf(AgentBusyError);
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["SECOND", "FIRST"]);
			expect(JSON.stringify(mock.calls[0].context.messages)).toContain("FIRST");
			expect(mock.calls).toHaveLength(2);
			expect(session.isJudgingPrompt).toBe(false);
		});

		it("lets a batch command await its own message before the follow-up runs", async () => {
			const { session, runner, mock } = sessionWith(promptPlugin("batch-command"));
			vi.spyOn(runner, "getCommand").mockImplementation(name =>
				name === "note"
					? {
							name,
							extensionPath: "note.ts",
							handler: async () => {
								await session.sendUserMessage("FROM COMMAND");
							},
						}
					: undefined,
			);
			await session.prompt("/note", { followUps: ["ITEM TWO"] });
			await session.waitForIdle();
			const [command, second] = positions(mock, "FROM COMMAND", "ITEM TWO");
			expect(command).toBeGreaterThan(-1);
			expect(second).toBeGreaterThan(command);
			expect(session.isJudgingPrompt).toBe(false);
		});

		for (const [how, send] of [
			["a queued prompt", (target: AgentSession) => target.prompt("BRAVO", { streamingBehavior: "followUp" })],
			["a follow-up", (target: AgentSession) => target.followUp("BRAVO")],
		] as const) {
			it(`keeps a batch together when ${how} arrives while hooks judge it`, async () => {
				const plugin = hold(promptPlugin("batch-order"), "ALPHA");
				const turn = Promise.withResolvers<void>();
				const { session, mock } = sessionWith(plugin, turn.promise);
				const batch = session.prompt("ALPHA one", { followUps: ["ALPHA two", "ALPHA three"] });
				await until(() => calls(plugin).length > 0, "a hook call");
				const sent = send(session);
				await settle();
				release(plugin);
				await sent;
				turn.resolve();
				await batch;
				await session.waitForIdle();
				const order = positions(mock, "ALPHA one", "ALPHA two", "ALPHA three", "BRAVO");
				expect(order[0]).toBeGreaterThan(-1);
				expect(order).toEqual(order.toSorted((a, b) => a - b));
			});
		}

		it("starts no queued message while hooks judge a prompt, and runs it if they refuse that prompt", async () => {
			for (const refused of [false, true]) {
				const { session, runner, mock } = sessionWith();
				const { promise: judged, resolve: judge } = Promise.withResolvers<void>();
				const hooks = new InProcessHooks();
				hooks.onPrompt = async text => {
					if (text !== "ALPHA one") return undefined;
					await judged;
					return refused ? { deny: "no" } : undefined;
				};
				runner.setPortableHooks(hooks);
				const batch = session.prompt("ALPHA one", { followUps: ["ALPHA two"] }).catch((error: unknown) => error);
				await session.followUp("BRAVO");
				// The follow-up is queued on an idle session: time enough for it to start a run.
				await settle();
				expect(mock.calls).toHaveLength(0);
				judge();
				await batch;
				await session.waitForIdle();
				const order = refused ? positions(mock, "BRAVO") : positions(mock, "ALPHA one", "ALPHA two", "BRAVO");
				expect(order[0]).toBeGreaterThan(-1);
				expect(order).toEqual(order.toSorted((a, b) => a - b));
			}
		});

		it("leaves a batch that was itself queued behind what was queued before it", async () => {
			const plugin = promptPlugin("batch-queued");
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const run = session.prompt("start");
			await until(() => mock.calls.length > 0, "a model call");
			await session.followUp("BRAVO");
			await session.prompt("ALPHA one", { streamingBehavior: "followUp", followUps: ["ALPHA two"] });
			turn.resolve();
			await run;
			await session.waitForIdle();
			const order = positions(mock, "BRAVO", "ALPHA one", "ALPHA two");
			expect(order[0]).toBeGreaterThan(-1);
			expect(order).toEqual(order.toSorted((a, b) => a - b));
		});

		const agentNote = { customType: "note", attribution: "agent" as const, display: false, content: "AGENT NOTE" };

		it("sends an agent message with follow-ups when the prompt judged before it is refused", async () => {
			const plugin = makePlugin(
				"refuse-then-note",
				{ UserPromptSubmit: { output: { decision: "deny", reason: "no" } } },
				{ events: ["UserPromptSubmit"] },
			);
			fs.writeFileSync(
				path.join(plugin.root, "handler.ts"),
				HANDLER_SOURCE.replace(
					"const responses",
					'if (input.prompt !== "REFUSED") process.exit(0);\nconst responses',
				),
			);
			hold(plugin, "REFUSED");
			const { session, mock } = sessionWith(plugin);
			const refused = session.prompt("REFUSED").catch((error: unknown) => error);
			await until(() => calls(plugin).length > 0, "a hook call");
			const note = session.promptCustomMessage(agentNote, { followUps: ["AFTER NOTE"] });
			await settle();
			release(plugin);
			await note;
			await session.waitForIdle();
			expect(await refused).toBeInstanceOf(PluginHookPromptDeniedError);
			const [first, after] = positions(mock, "AGENT NOTE", "AFTER NOTE");
			expect(first).toBeGreaterThan(-1);
			expect(after).toBeGreaterThan(first);
		});

		it("still refuses an agent message with follow-ups as busy once the prompt judged before it runs", async () => {
			const plugin = hold(promptPlugin("busy-note"));
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const first = session.prompt("first");
			await until(() => calls(plugin).length > 0, "a hook call");
			const note = session.promptCustomMessage(agentNote, { followUps: ["never"] }).catch((error: unknown) => error);
			await settle();
			release(plugin);
			expect(await note).toBeInstanceOf(AgentBusyError);
			turn.resolve();
			await first;
			await session.waitForIdle();
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["first"]);
			expect(mock.calls).toHaveLength(1);
		});

		it("runs the text a command returned, with its follow-ups, after a prompt that came during the command", async () => {
			const plugin = promptPlugin("command-text");
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const { promise: running, resolve: entered } = Promise.withResolvers<void>();
			const { promise: finish, resolve: finishCommand } = Promise.withResolvers<void>();
			session.setMCPPromptCommands([
				{
					path: "expand",
					resolvedPath: "expand",
					source: "project",
					command: {
						name: "expand",
						description: "expand",
						execute: async () => {
							entered();
							await finish;
							return "COMMAND TEXT";
						},
					},
				},
			]);
			const batch = session.prompt("/expand", { followUps: ["COMMAND NEXT"] });
			await running;
			const other = session.prompt("MEANWHILE");
			await until(() => mock.calls.length > 0, "a model call");
			finishCommand();
			await settle();
			turn.resolve();
			await Promise.all([batch, other]);
			await session.waitForIdle();
			const order = positions(mock, "MEANWHILE", "COMMAND TEXT", "COMMAND NEXT");
			expect(order[0]).toBeGreaterThan(-1);
			expect(order).toEqual(order.toSorted((a, b) => a - b));
			expect(session.isJudgingPrompt).toBe(false);
		});

		it("judges batched follow-ups once and delivers their context", async () => {
			const plugin = promptPlugin("batch");
			const { session, mock } = sessionWith(plugin);
			await session.prompt("first", { followUps: ["second"] });
			await session.waitForIdle();
			expect(
				calls(plugin)
					.map(call => call.input.prompt)
					.sort(),
			).toEqual(["first", "second"]);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages).match(/only for this request/g)).toHaveLength(2);
		});

		it.each(["deny", "context"] as const)("judges a side question before it reaches the model: %s", async verdict => {
			const plugin = makePlugin(
				"side",
				{
					UserPromptSubmit: {
						output:
							verdict === "deny"
								? { decision: "deny", reason: "Not here." }
								: { additional_context: "Mind the release notes." },
					},
				},
				{ events: ["UserPromptSubmit"] },
			);
			const { session, mock } = sessionWith(plugin);
			const asked = runBtwTurn(session, {
				question: "What is the secret?",
				conversationKey: "btw:1:0",
				onTextDelta: () => {},
				signal: new AbortController().signal,
			});
			if (verdict === "deny") {
				await expect(asked).rejects.toThrow('Prompt blocked by plugin hook "side plugin": Not here.');
				expect(mock.calls).toHaveLength(0);
			} else {
				expect((await asked).replyText).toBe("done");
				expect(requestText(mock, 0)).toContain("Mind the release notes.");
			}
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["What is the secret?"]);
		});

		it("judges a side question asked while the main agent works, without holding its turn", async () => {
			const plugin = promptPlugin("side-busy");
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin);
			// Holds only the main agent's reply.
			mock.push(async () => {
				await turn.promise;
				return { content: ["done"] };
			});
			const run = session.prompt("main work");
			await until(() => mock.calls.length > 0, "a model call");
			await session.runEphemeralTurn({ promptText: "wrapped question", submission: "question" });
			turn.resolve();
			await run;
			// A side turn the agent makes for itself is no submission.
			await session.runEphemeralTurn({ promptText: "recap" });
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["main work", "question"]);
			expect(session.isJudgingPrompt).toBe(false);
		});

		it("cancels a side question while a hook judges it", async () => {
			const plugin = hold(promptPlugin("side-cancel"));
			const { session, mock } = sessionWith(plugin);
			const controller = new AbortController();
			const asked = session
				.runEphemeralTurn({ promptText: "wrapped", submission: "question", signal: controller.signal })
				.catch((error: unknown) => error);
			await until(() => calls(plugin).length > 0, "a hook call");
			controller.abort();
			expect(await asked).toBeInstanceOf(Error);
			expect(mock.calls).toHaveLength(0);
		});

		const toolCall = (id: string, command: string): MockResponse => ({
			content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
			stopReason: "toolUse",
		});

		it("gives the side model the context PostToolUse adds to its tool results", async () => {
			const plugin = makePlugin(
				"side-post",
				{ PostToolUse: { output: { additional_context: "Generated file: do not trust." } } },
				{ events: ["PostToolUse"] },
			);
			const wrapped: AgentTool[] = [];
			const { session, mock, runner } = sessionWith(plugin, undefined, undefined, "main", {
				sideTools: { names: () => ["bash"], create: () => ({ tools: wrapped, release: () => {} }) },
				sideGetToolContext: call =>
					toolContext({ "tools.approvalMode": "yolo" }, { addAdditionalContext: call?.addAdditionalContext }),
			});
			wrapped.push(new ExtensionToolWrapper(bash([]), runner));
			mock.push(toolCall("side-1", "ls"));
			const result = await session.runEphemeralTurn({ promptText: "look", readTools: { names: ["bash"] } });
			expect(calls(plugin)).toHaveLength(1);
			expect(mock.calls).toHaveLength(2);
			expect(requestText(mock, 1)).toContain("Generated file: do not trust.");
			// A follow-up replays the round, its context included.
			expect(JSON.stringify(result.messages)).toContain("Generated file: do not trust.");
		});

		it("judges ACP input joining a live turn", async () => {
			const plugin = promptPlugin("join");
			const turn = Promise.withResolvers<void>();
			const { session, mock } = sessionWith(plugin, turn.promise);
			const run = session.prompt("start");
			await until(() => mock.calls.length > 0, "a model call");
			const joined = await session.joinActiveTurn("interrupt");
			turn.resolve();
			await run;
			expect(joined).toBe(true);
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["start", "interrupt"]);
		});

		it("keeps the order of quick submissions and shows no refused prompt to a hook", async () => {
			const plugin = hold(promptPlugin("order"), "one");
			const { session, mock } = sessionWith(plugin, new Promise<void>(() => {}));
			const run = session.prompt("start");
			await until(() => mock.calls.length > 0, "a model call");
			await expect(session.prompt("busy")).rejects.toThrow();
			const queueing = Promise.all([session.followUp("one"), session.followUp("two")]);
			await until(() => calls(plugin).length === 2, "the first follow-up's judgment");
			await settle();
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["start", "one"]);
			release(plugin);
			await queueing;
			expect(calls(plugin).map(call => call.input.prompt)).toEqual(["start", "one", "two"]);
			const queued = JSON.stringify(session.agent.peekFollowUpQueue());
			expect(queued.indexOf('"one"')).toBeLessThan(queued.indexOf('"two"'));
			session.clearQueue();
			await session.abort();
			await run;
		});

		it.each([{ args: "go" }, undefined])(
			"a hook can refuse a user skill before dispatch with details %j",
			async details => {
				const plugin = makePlugin("skill", { UserPromptSubmit: { output: { decision: "deny", reason: "stop" } } });
				const { session, mock } = sessionWith(plugin);
				await expect(
					session.promptCustomMessage({
						customType: "skill-prompt",
						attribution: "user",
						display: true,
						content: "expanded skill",
						details,
					}),
				).rejects.toBeInstanceOf(PluginHookPromptDeniedError);
				expect(mock.calls).toHaveLength(0);
			},
		);

		it.each([false, true])("honors throwOnDrop=%j when aborted during a skill hook", async throwOnDrop => {
			const plugin = hold(promptPlugin("abort-skill"));
			const { session, mock } = sessionWith(plugin);
			const submission = session.promptCustomMessage(
				{ customType: "skill-prompt", attribution: "user", display: true, content: "expanded skill" },
				{ throwOnDrop },
			);
			const result = submission.catch(error => error);
			await until(() => calls(plugin).length > 0, "a hook call");
			await session.abort();
			if (throwOnDrop) expect(await result).toBeInstanceOf(PromptDroppedError);
			else expect(await result).toBe(true);
			expect(mock.calls).toHaveLength(0);
		});

		for (const mode of ["steer", "followUp"] as const) {
			it("keeps a " + mode + " queued across an abort during preparation without hooks", async () => {
				const { session } = sessionWith();
				await session.withQueueDrainPaused(async () => {
					const submission = session[mode]("keep me");
					await session.abort();
					await submission;
					expect(session.removeQueuedMessage("keep me", mode === "steer" ? "steering" : mode)).toBe(true);
				});
			});

			it("hands back a cancelled " + mode + " while the hook runs", async () => {
				const plugin = hold(promptPlugin("abort-" + mode));
				const { session, mock } = sessionWith(plugin);
				const dropped = vi.fn();
				session.setPromptDropped(dropped);
				await session.withQueueDrainPaused(async () => {
					const submission = session[mode]("cancel me");
					await until(() => calls(plugin).length > 0, "a hook call");
					await session.abort();
					await submission;
					expect(session.queuedMessageCount).toBe(0);
					expect(dropped.mock.calls).toEqual([[{ text: "cancel me" }]]);
				});
				expect(mock.calls).toHaveLength(0);
			});
		}

		it("removes the hook context with its queued message", async () => {
			const { session } = sessionWith(promptPlugin("remove"));
			await session.withQueueDrainPaused(async () => {
				await session.followUp("remove this");
				expect(session.agent.peekFollowUpQueue()).toHaveLength(2);
				expect(session.removeQueuedMessage("remove this", "followUp")).toBe(true);
				expect(session.agent.peekFollowUpQueue()).toEqual([]);
			});
		});

		it("judges the bound image reference that the follow-up carries", async () => {
			const plugin = promptPlugin("image");
			const { session } = sessionWith(plugin);
			await session.withQueueDrainPaused(async () => {
				await session.followUp(
					'look <IMG id="9" size="1x1"/>',
					[
						{
							type: "image",
							mimeType: "image/png",
							data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
						},
					],
					{ richText: ["look ", { type: "image", n: 9, dims: { w: 1, h: 1 } }] },
				);
				expect(session.agent.peekFollowUpQueue().at(-1)).toMatchObject({ richText: ["look ", { ref: 1 }] });
				expect(calls(plugin)[0].input.prompt).toContain('<IMG id="1"');
				session.clearQueue();
			});
		});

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
		expect(await runner.emitPortableSessionStart()).toMatchObject({
			customType: PORTABLE_HOOK_CONTEXT_MESSAGE_TYPE,
			display: false,
		});
		expect(await runner.emitPortableSessionStart()).toBeUndefined();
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
