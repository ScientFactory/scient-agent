/**
 * Every tool execution passes PreToolUse and PostToolUse once, paired by an id of its own. Providers
 * reuse call ids (`call_0` in every reply), so each case below gives independent dispatches the same one.
 */
import { afterEach, beforeEach, expect, it, setDefaultTimeout } from "bun:test";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { HookSessions, InProcessHooks, type ToolHookCall, until } from "./helpers/hook-session";

setDefaultTimeout(60_000);

let sessions: HookSessions;
let hooks: InProcessHooks;
beforeEach(() => {
	sessions = new HookSessions();
	hooks = new InProcessHooks(["PreToolUse", "PostToolUse"]);
	hooks.onTool = call => (pathOf(call.input) === "main.txt" ? { deny: "No main file." } : undefined);
});
afterEach(async () => {
	await sessions.dispose();
});

const pathOf = (input: unknown) => (input as { path?: string }).path;

const readCall = (file: string, name = "read"): MockResponse => ({
	content: [{ type: "toolCall", id: "call_0", name, arguments: { path: file } }],
	stopReason: "toolUse",
});

type Execute = (file: string, id: string, context: AgentToolContext | undefined) => Promise<void> | void;

function readTool(runner: ExtensionRunner, executed: string[], during?: Execute, name = "read"): AgentTool {
	const tool = {
		name,
		label: name,
		description: "Reads a file",
		parameters: Type.Object({ path: Type.String() }),
		approval: "read",
		execute: async (id: string, params: { path: string }, _signal: unknown, _update: unknown, context: unknown) => {
			executed.push(params.path);
			await during?.(params.path, id, context as AgentToolContext | undefined);
			return { content: [{ type: "text", text: `contents of ${params.path}` }] };
		},
	} as unknown as AgentTool;
	return new ExtensionToolWrapper(tool, runner);
}

const context = () =>
	({
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
	}) as unknown as AgentToolContext;

/** A session whose main agent and side turns both have `read`. */
async function withSideRead(executed: string[], reply: (index: number) => MockResponse, during?: Execute) {
	const side: AgentTool[] = [];
	const created = await sessions.create({
		hooks,
		reply,
		tools: runner => [readTool(runner, executed, during)],
		config: {
			sideTools: { names: () => ["read"], create: () => ({ tools: side, release: () => {} }) },
			sideGetToolContext: context,
		},
	});
	side.push(readTool(created.runner, executed, during));
	const ask = () => created.session.runEphemeralTurn({ promptText: "look", readTools: { names: ["read"] } });
	return { ...created, ask };
}

/** The events of each file, checking that a file's pair shares one id no other file has. */
function pairs(calls: readonly ToolHookCall[]): Record<string, string[]> {
	const byFile: Record<string, string[]> = {};
	const owner = new Map<string, string>();
	for (const call of calls) {
		const file = pathOf(call.input)!;
		(byFile[file] ??= []).push(call.event);
		expect(owner.get(call.id) ?? file).toBe(file);
		owner.set(call.id, file);
		expect(call.id).not.toBe("call_0");
	}
	expect(owner.size).toBe(Object.keys(byFile).length);
	return byFile;
}

const PAIR = ["PreToolUse", "PostToolUse"];

it("judges a side turn's call after a hook denied the main agent's call with the same id", async () => {
	const executed: string[] = [];
	const replies = [readCall("main.txt"), { content: ["ok"] }, readCall("side.txt"), { content: ["answer"] }];
	const { session, ask, request } = await withSideRead(executed, index => replies[index]);
	await session.prompt("read main");
	await session.waitForIdle();
	expect(request(1)).toContain("No main file.");
	await ask();
	expect(executed).toEqual(["side.txt"]);
	expect(pairs(hooks.tools)).toEqual({ "main.txt": ["PreToolUse"], "side.txt": PAIR });
});

it("denies a side turn's call although the main agent's call with the same id was allowed", async () => {
	const executed: string[] = [];
	const replies = [readCall("other.txt"), { content: ["ok"] }, readCall("main.txt"), { content: ["answer"] }];
	const { session, ask, request } = await withSideRead(executed, index => replies[index]);
	await session.prompt("read other");
	await session.waitForIdle();
	await ask();
	expect(executed).toEqual(["other.txt"]);
	expect(request(3)).toContain("No main file.");
	expect(pairs(hooks.tools)).toEqual({ "other.txt": PAIR, "main.txt": ["PreToolUse"] });
});

it("keeps concurrent main and side calls with the same id apart", async () => {
	const executed: string[] = [];
	const mainRuns = Promise.withResolvers<void>();
	const replies = [readCall("a.txt"), readCall("side.txt"), { content: ["one"] }, { content: ["two"] }];
	const { session, ask } = await withSideRead(
		executed,
		index => replies[index],
		async file => {
			if (file === "a.txt") await mainRuns.promise;
		},
	);
	const run = session.prompt("read a");
	await until(() => executed.includes("a.txt"), "the main call to run");
	await ask();
	mainRuns.resolve();
	await run;
	await session.waitForIdle();
	expect(executed).toEqual(["a.txt", "side.txt"]);
	expect(pairs(hooks.tools)).toEqual({ "a.txt": PAIR, "side.txt": PAIR });
});

it("judges a side call that runs while a hook still decides the main call with the same id", async () => {
	const executed: string[] = [];
	const verdict = Promise.withResolvers<void>();
	const deny = hooks.onTool;
	hooks.onTool = async call => {
		if (pathOf(call.input) === "main.txt") await verdict.promise;
		return await deny(call);
	};
	const replies = [readCall("main.txt"), readCall("side.txt"), { content: ["one"] }, { content: ["two"] }];
	const { session, ask } = await withSideRead(executed, index => replies[index]);
	const run = session.prompt("read main");
	await until(() => hooks.tools.length === 1, "the main call to be judged");
	await ask();
	verdict.resolve();
	await run;
	await session.waitForIdle();
	expect(executed).toEqual(["side.txt"]);
	expect(pairs(hooks.tools)).toEqual({ "main.txt": ["PreToolUse"], "side.txt": PAIR });
});

it("judges the next call after one abandoned while a hook decided it", async () => {
	const executed: string[] = [];
	const verdict = Promise.withResolvers<void>();
	hooks.onTool = async call => {
		if (pathOf(call.input) === "gone.txt") await verdict.promise;
		return undefined;
	};
	const replies = [readCall("gone.txt"), readCall("next.txt"), { content: ["ok"] }];
	const { session, ask } = await withSideRead(executed, index => replies[index]);
	const run = session.prompt("read gone").catch(() => undefined);
	await until(() => hooks.tools.length === 1, "the call to be judged");
	const aborted = session.abort();
	verdict.resolve();
	await aborted;
	await run;
	await ask();
	expect(executed).toEqual(["next.txt"]);
	expect(pairs(hooks.tools)).toEqual({ "gone.txt": ["PreToolUse"], "next.txt": PAIR });
});

it("judges the calls of a subagent sharing its parent's hooks and call ids", async () => {
	const executed: string[] = [];
	const create = (kind: "main" | "sub", file: string) => {
		const replies = [readCall(file), { content: ["ok"] }];
		return sessions.create({
			hooks,
			kind,
			reply: index => replies[index],
			tools: runner => [readTool(runner, executed)],
		});
	};
	const parent = await create("main", "main.txt");
	const child = await create("sub", "child.txt");
	await Promise.all([parent.session.prompt("go"), child.session.prompt("go", { attribution: "agent" })]);
	await Promise.all([parent.session.waitForIdle(), child.session.waitForIdle()]);
	expect(executed).toEqual(["child.txt"]);
	expect(pairs(hooks.tools)).toEqual({ "main.txt": ["PreToolUse"], "child.txt": PAIR });
});

it("judges a tool run inside another tool's call, by any name, under its own id", async () => {
	const executed: string[] = [];
	const nested: AgentTool[] = [];
	const replies = [readCall("outer.txt"), { content: ["ok"] }];
	const { session, runner } = await sessions.create({
		hooks,
		reply: index => replies[index],
		tools: own => [
			readTool(own, executed, async (file, id, ctx) => {
				if (file !== "outer.txt") return;
				// As tool commands in a bash line, eval and worker bridges do: the parent's id and context.
				await nested[0].execute(id, { path: "inner.txt" }, undefined, undefined, ctx);
				await nested[1].execute(id, { path: "same-name.txt" }, undefined, undefined, ctx);
				await expect(nested[1].execute(id, { path: "main.txt" }, undefined, undefined, ctx)).rejects.toThrow(
					"No main file.",
				);
			}),
		],
	});
	nested.push(readTool(runner, executed, undefined, "peek"), readTool(runner, executed));
	await session.prompt("read outer");
	await session.waitForIdle();
	expect(executed).toEqual(["outer.txt", "inner.txt", "same-name.txt"]);
	expect(pairs(hooks.tools)).toEqual({
		"outer.txt": PAIR,
		"inner.txt": PAIR,
		"same-name.txt": PAIR,
		"main.txt": ["PreToolUse"],
	});
});

it.each([
	["no context", null],
	["a context of its own", "own"],
] as const)("pairs the events of an agent whose host gives its tools %s", async (_, toolContext) => {
	const executed: string[] = [];
	const replies = [readCall("main.txt"), readCall("one.txt"), { content: ["ok"] }];
	const { session } = await sessions.create({
		hooks,
		toolContext,
		reply: index => replies[index],
		tools: runner => [readTool(runner, executed)],
	});
	await session.prompt("go");
	await session.waitForIdle();
	expect(executed).toEqual(["one.txt"]);
	expect(pairs(hooks.tools)).toEqual({ "main.txt": ["PreToolUse"], "one.txt": PAIR });
});

it("judges each direct execution, with or without a context", async () => {
	const executed: string[] = [];
	const { runner } = await sessions.create({ hooks });
	const tool = readTool(runner, executed);
	await expect(tool.execute("call_0", { path: "main.txt" }, undefined, undefined, context())).rejects.toThrow(
		"No main file.",
	);
	await tool.execute("call_0", { path: "one.txt" }, undefined, undefined, context());
	await tool.execute("call_0", { path: "two.txt" });
	expect(executed).toEqual(["one.txt", "two.txt"]);
	expect(pairs(hooks.tools)).toEqual({ "main.txt": ["PreToolUse"], "one.txt": PAIR, "two.txt": PAIR });
});

it("judges what runs beside or after an undecided call when the host gives tools no context", async () => {
	const executed: string[] = [];
	const verdict = Promise.withResolvers<void>();
	hooks.onTool = async call => {
		if (pathOf(call.input) === "gone.txt") await verdict.promise;
		return undefined;
	};
	const tools: AgentTool[] = [];
	const { session } = await sessions.create({
		hooks,
		toolContext: null,
		reply: index => [readCall("gone.txt"), { content: ["ok"] }][index],
		tools: runner => {
			tools.push(
				readTool(runner, executed, async (file, id) => {
					if (file === "beside.txt") await tools[0].execute(id, { path: "nested.txt" });
				}),
			);
			return tools;
		},
	});
	const run = session.prompt("read gone").catch(() => undefined);
	await until(() => hooks.tools.length === 1, "the call to be judged");
	await tools[0].execute("call_0", { path: "beside.txt" });
	const aborted = session.abort();
	verdict.resolve();
	await aborted;
	await run;
	await tools[0].execute("call_0", { path: "after.txt" });
	expect(executed).toEqual(["beside.txt", "nested.txt", "after.txt"]);
	expect(pairs(hooks.tools)).toEqual({
		"gone.txt": ["PreToolUse"],
		"beside.txt": PAIR,
		"nested.txt": PAIR,
		"after.txt": PAIR,
	});
});
