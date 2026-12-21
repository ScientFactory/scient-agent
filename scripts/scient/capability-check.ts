#!/usr/bin/env bun
/**
 * Credential-free compiled-runtime proof. Uses loopback stubs, preserves fixture evidence, and never touches real sessions.
 * Its last phase drives the candidate as a shipped Scient Desktop does, from that Desktop's frozen wire fixture.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { strict as assert } from "node:assert";
import { ptree, readJsonl } from "@oh-my-pi/pi-utils";
import type { RpcReadyFrame, RpcResponse } from "../../packages/coding-agent/src/modes/rpc/rpc-types";
import { RpcClient, type RpcClientOptions } from "../../packages/coding-agent/src/modes/rpc/rpc-client";

const candidate = process.argv[2];
const previous = process.argv[3];
if (!candidate || !previous || !path.isAbsolute(candidate) || !path.isAbsolute(previous))
	throw new Error("Usage: bun scripts/scient/capability-check.ts <absolute-candidate> <absolute-previous>");
// Never inherit credentials or other agents' discovery variables in this probe.
for (const name of Object.keys(process.env))
	if (!["PATH", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR", "COMSPEC"].includes(name)) delete process.env[name];
const root = fs.mkdtempSync(path.join(os.tmpdir(), "scient-agent-capability-"));
const home = path.join(root, "home");
const state = path.join(root, "state");
const cwd = path.join(root, "workspace");
for (const dir of [home, state, cwd, path.join(state, "agent", "skills", "alignment-proof")])
	fs.mkdirSync(dir, { recursive: true });
const sentinel = `SKILL_${path.basename(root)}`;
fs.writeFileSync(
	path.join(state, "agent", "skills", "alignment-proof", "SKILL.md"),
	`---\nname: alignment-proof\ndescription: Native alignment qualification only.\n---\n\n${sentinel}\n`,
);
const DESKTOP_ASK_FORM = `<form><fieldset><legend>Failed samples</legend><label><input type="radio" name="failed" value="drop" checked> Drop them</label><label><input type="radio" name="failed" value="keep"> Keep them, flagged</label></fieldset></form>`;
let phase = "old";
const requests: Array<{ phase: string; child: boolean; tools: string[]; body: string }> = [];
let childStarts = 0;
const childGate = Promise.withResolvers<void>();
const bothChildren = childGate.promise;
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 120,
	async fetch(request) {
		// Oh My Pi probes a keyless custom provider's server for a local engine (`GET /v1/models`, `/version`, ...).
		if (request.method !== "POST") return new Response(null, { status: 404 });
		const raw = await request.text();
		const body = JSON.parse(raw) as {
			messages?: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
			tools?: Array<{ function?: { name?: string } }>;
		};
		const names = body.tools?.flatMap(tool => (tool.function?.name ? [tool.function.name] : [])) ?? [];
		// A subagent's first user message carries its assignment: ALPHA or BETA, this probe's two.
		const assignment = JSON.stringify(body.messages?.find(message => message.role === "user")?.content ?? "");
		const child = /(?:ALPHA|BETA): run printf/.test(assignment);
		requests.push({ phase, child, tools: names, body: raw });
		const results = body.messages?.filter(message => message.role === "tool") ?? [];
		const text = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));
		const output = results.map(message => text(message.content)).join("\n");
		let call: { name: string; args: unknown } | undefined;
		let answer = "";
		const called = (name: string) => results.some(message => message.tool_call_id?.startsWith(`${name}-`));
		if (phase === "desktop") {
			if (!called("scient_fixture_echo")) {
				assert.ok(raw.includes("DESKTOP_AWARENESS_SENTINEL"), "the host extension's prompt must reach the model");
				assert.ok(
					raw.includes("Wire Fixture, a Scient connector"),
					"the host connector's service must reach the model",
				);
				call = { name: "scient_fixture_echo", args: { text: "WIRE_ECHO_42" } };
			} else if (!called("bash")) {
				assert.match(output, /WIRE_ECHO_42:essential/);
				// Desktop's prompt tells the model to run a discoverable tool as a shell command.
				assert.ok(!names.includes("wirefixture_lookup"), "a discoverable host tool is a shell command");
				call = { name: "bash", args: { command: `wirefixture_lookup -j '{"query":"42"}'`, timeout: 5 } };
			} else if (!called("ask")) {
				assert.match(output, /LOOKUP_42/);
				call = { name: "ask", args: { html: DESKTOP_ASK_FORM } };
			} else {
				assert.match(output, /keep/, "the host's answer must reach the model");
				answer = "DESKTOP_WIRE_OK";
			}
		} else if (phase !== "native") answer = phase === "old" ? "OLD_SESSION_PROOF" : "UPGRADED_SESSION_PROOF";
		else if (child) {
			if (results.length === 0) {
				childStarts++;
				if (childStarts === 2) childGate.resolve();
				await bothChildren;
				call = { name: "bash", args: { command: "printf CHILD_COMPUTED_42", timeout: 5 } };
			} else {
				assert.ok(output.includes("CHILD_COMPUTED_42"), "actual child shell result must reach its model");
				// Before 18.10 a subagent returned through a `yield` tool; since then its final answer is its result.
				if (names.includes("yield") && !results.some(message => message.tool_call_id?.startsWith("yield-")))
					call = { name: "yield", args: { data: { proof: "CHILD_COMPUTED_42" } } };
				else answer = "CHILD_COMPUTED_42";
			}
		} else if (!results.some(message => message.tool_call_id?.startsWith("eval-")))
			call = {
				name: "eval",
				args: { language: "js", code: "console.log(JSON.stringify({proof:'EVAL_JS_OK',value:6*7}))", timeout: 5 },
			};
		else if (!results.some(message => message.tool_call_id?.startsWith("read-"))) {
			assert.match(output, /EVAL_JS_OK/);
			assert.match(output, /42/);
			call = { name: "read", args: { path: "skill://alignment-proof" } };
		} else if (!results.some(message => message.tool_call_id?.startsWith("bash-"))) {
			assert.ok(output.includes(sentinel), "actual skill text must arrive at model");
			call = {
				name: "bash",
				args: { command: "printf ARTIFACT_42 > alignment-artifact.txt; cat alignment-artifact.txt", timeout: 5 },
			};
		} else if (!results.some(message => message.tool_call_id?.startsWith("task-"))) {
			assert.match(output, /ARTIFACT_42/);
			call = {
				name: "task",
				args: {
					i: "two-child-proof",
					context: "Bounded alignment qualification",
					tasks: [
						{ agent: "task", task: "ALPHA: run printf CHILD_COMPUTED_42 and answer with that exact result." },
						{ agent: "task", task: "BETA: run printf CHILD_COMPUTED_42 and answer with that exact result." },
					],
				},
			};
		} else answer = "NATIVE_CAPABILITIES_OK";
		if (call) assert.ok(names.includes(call.name), `required tool ${call.name} missing`);
		const chunk = (delta: unknown, finish: string | null) =>
			`data: ${JSON.stringify({ id: "capability-proof", object: "chat.completion.chunk", created: 1, model: "proof", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
		const payload = call
			? chunk(
					{
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: `${call.name}-${requests.length}`,
								type: "function",
								function: { name: call.name, arguments: JSON.stringify(call.args) },
							},
						],
					},
					null,
				) + chunk({}, "tool_calls")
			: chunk({ role: "assistant", content: answer }, null) + chunk({}, "stop");
		return new Response(payload + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
	},
});
fs.writeFileSync(
	path.join(state, "agent", "models.yml"),
	`providers:\n  alignment-proof:\n    api: openai-completions\n    baseUrl: http://127.0.0.1:${server.port}/v1\n    auth: none\n    models:\n      - id: proof\n        name: Proof\n        contextWindow: 16384\n        maxTokens: 2048\n        input: [text]\n        reasoning: false\n`,
);
fs.writeFileSync(path.join(state, "agent", "config.yml"), "retry:\n  enabled: false\ndisabledProviders:\n  - ollama\n");
const env = {
	HOME: home,
	USERPROFILE: home,
	PATH: process.env.PATH ?? "",
	SCIENT_AGENT_ROOT: state,
	HTTPS_PROXY: "http://127.0.0.1:9",
	HTTP_PROXY: "http://127.0.0.1:9",
	NO_PROXY: "127.0.0.1,localhost,::1",
};
let active: RpcClient | undefined;
const client = (binary: string, extra: string[] = [], spawn?: RpcClientOptions["spawn"]) =>
	new RpcClient({
		command: [binary],
		spawn,
		cwd,
		env,
		provider: "alignment-proof",
		model: "proof",
		sessionDir: path.join(state, "sessions"),
		args: ["--no-extensions", ...extra],
	});
/**
 * One conversation as a shipped Desktop holds it (SA-03): its launch, session start and answers,
 * frozen in `fixtures/desktop-0.6.34-*`. This host-side reader is independent of the candidate's
 * own RPC client, so a frame a shipped Desktop cannot use fails the check.
 */
async function desktopWire(): Promise<string[]> {
	const fixtures = path.join(import.meta.dir, "fixtures");
	const wire = (await Bun.file(path.join(fixtures, "desktop-0.6.34-wire.json")).json()) as {
		runtimeInfo: {
			product: string;
			upstream: string;
			rpcProtocolVersion: number;
			hostCommands: string[];
			enableSources: string[];
		};
		args: string[];
		env: Record<string, string>;
		startup: Array<{ type: string } & Record<string, unknown>>;
	};
	// Desktop identifies the executable, and offers its host commands and plugin sources, from this.
	const info = JSON.parse(
		Bun.spawnSync([candidate, "--runtime-info"], { env: { ...Bun.env, ...env } }).stdout.toString(),
	);
	const expected = wire.runtimeInfo;
	assert.equal(info.product, expected.product);
	assert.match(info.version, /^\d+\.\d+\.\d+/);
	assert.equal(info.upstream?.name, expected.upstream);
	assert.match(info.upstream?.version, /^\d+\.\d+\.\d+/);
	assert.ok(info.rpcProtocolVersions?.includes(expected.rpcProtocolVersion), "runtime info must offer RPC v2");
	for (const name of expected.hostCommands) assert.ok(info.hostCommands?.includes(name), `host command ${name}`);
	for (const name of expected.enableSources) assert.ok(info.enableSources?.includes(name), `source ${name}`);
	const extension = path.join(fixtures, "desktop-0.6.34-extension.mjs");
	const args = [...wire.args, "--session-dir", path.join(state, "desktop-sessions"), "--extension", extension];
	const child = ptree.spawn([candidate, ...args], { cwd, env: { ...Bun.env, ...env, ...wire.env }, stdin: "pipe" });
	const lines = readJsonl<Record<string, unknown>>(child.stdout)[Symbol.asyncIterator]();
	const chunks = new Map<string, string[]>();
	const seen: string[] = [];
	let nextId = 0;
	const fail = (message: string): never => {
		throw new Error(`${message}. Stderr: ${child.peekStderr()}`);
	};
	// Protocol v2 splits a frame over 256 KiB into base64 `rpc_chunk` lines; Desktop reassembles them.
	const read = async (): Promise<Record<string, unknown>> => {
		for (;;) {
			const { value, done } = await lines.next();
			if (done) return fail("the candidate closed its output");
			if (value.type !== "rpc_chunk") return value;
			const key = String(value.chunkId);
			const parts = chunks.get(key) ?? [];
			parts[Number(value.index)] = String(value.data);
			chunks.set(key, parts);
			if (parts.filter(Boolean).length < Number(value.count)) continue;
			chunks.delete(key);
			return JSON.parse(Buffer.concat(parts.map(part => Buffer.from(part, "base64"))).toString("utf8"));
		}
	};
	const write = (frame: object) => {
		child.stdin.write(`${JSON.stringify(frame)}\n`);
		child.stdin.flush();
	};
	// Desktop's answer to an ask card (OmpAsk.ts): the chosen options' exact labels.
	const answerAsk = (frame: Record<string, unknown>) => {
		const questions = frame.questions as Array<{
			id?: string;
			question?: string;
			options?: Array<{ label?: string }>;
			recommended?: number;
		}>;
		assert.ok(Array.isArray(questions) && questions.length === 1, "an ask request carries the form's question");
		const [question] = questions;
		assert.ok(question?.id && question.question, "an ask question has an id and its text");
		assert.deepEqual(
			question.options?.map(option => option.label),
			["Drop them", "Keep them, flagged"],
		);
		assert.equal(question.recommended, 0, "the preselected option is the recommendation");
		write({
			type: "extension_ui_response",
			id: frame.id,
			answers: [{ id: question.id, selectedOptions: ["Keep them, flagged"] }],
		});
	};
	const until = async (done: (frame: Record<string, unknown>) => boolean) => {
		for (;;) {
			const frame = await read();
			const dialog = frame.type === "extension_ui_request" ? String(frame.method) : undefined;
			seen.push(dialog ? `extension_ui_request:${dialog}` : String(frame.type));
			if (frame.type === "extension_error") fail(`the host extension failed: ${JSON.stringify(frame)}`);
			if (dialog === "ask") answerAsk(frame);
			else if (dialog && ["select", "confirm", "input", "editor", "form"].includes(dialog))
				fail(`a host with the ask card received a ${dialog} dialog`);
			if (done(frame)) return frame;
		}
	};
	const command = async (frame: { type: string } & Record<string, unknown>) => {
		const id = String(++nextId);
		write({ ...frame, id });
		const response = await until(reply => reply.type === "response" && reply.id === id);
		assert.equal(response.command, frame.type);
		if (response.success !== true) fail(`${frame.type} failed: ${JSON.stringify(response)}`);
		return response.data as Record<string, unknown> | undefined;
	};
	try {
		const ready = await until(frame => frame.type === "ready");
		assert.ok((ready.supportedProtocolVersions as number[] | undefined)?.includes(2), "ready must offer RPC v2");
		for (const frame of wire.startup) {
			const data = await command(frame);
			if (frame.type === "negotiate_protocol") assert.equal(data?.protocolVersion, 2);
			if (frame.type === "set_ask_dialog") assert.equal(data?.enabled, true);
		}
		await command({ type: "set_model", provider: "alignment-proof", modelId: "proof" });
		const promptId = String(++nextId);
		write({ type: "prompt", message: "Use the host's tools, then ask one question.", id: promptId });
		let agentEnd: Record<string, unknown> | undefined;
		const result = await until(frame => {
			if (frame.type === "agent_end") agentEnd = frame;
			return frame.type === "prompt_result" && frame.id === promptId;
		});
		assert.equal(result.status, "completed", `the turn must complete: ${JSON.stringify(result)}`);
		assert.ok(agentEnd && agentEnd.isTerminal !== false, "the turn's agent_end must be terminal");
		if (!seen.includes("session_settled")) await until(frame => frame.type === "session_settled");
		const settled = await command({ type: "get_state" });
		assert.equal(settled?.isStreaming, false);
		assert.notEqual(settled?.isSettled, false);
		assert.ok(seen.includes("extension_ui_request:ask"));
		return seen;
	} finally {
		child.stdin.end();
		await Promise.race([child.exited, Bun.sleep(5000)]);
		child.kill();
	}
}

const guard = setTimeout(() => {
	void active?.stop();
	server.stop(true);
	throw new Error("Bounded probe exceeded 180 seconds");
}, 180000);
try {
	active = client(previous);
	await active.start();
	await active.promptAndWait("Create the old persisted session", undefined, 30000);
	const oldState = await active.getState();
	assert.ok(oldState.sessionFile);
	await active.stop();
	// The previous release's daemon may still hold its sockets for a few seconds; they cannot be copied and mean nothing to a copy.
	fs.cpSync(state, path.join(root, "pre-upgrade-state"), {
		recursive: true,
		filter: source => !fs.lstatSync(source).isSocket(),
	});
	phase = "upgrade";
	// RpcClient keeps the negotiated version private. Keep a copy of this short session's wire exchange.
	let handshake!: ReadableStream<Uint8Array>;
	active = client(candidate, ["--session", oldState.sessionFile], args => {
		const child = ptree.spawn([candidate, ...args], { cwd, env: { ...Bun.env, ...env }, stdin: "pipe" });
		const [stdout, copy] = child.stdout.tee();
		handshake = copy;
		return {
			stdin: child.stdin,
			stdout,
			exited: child.exited,
			peekStderr: () => child.peekStderr(),
			kill: (signal, graceMs) => child.kill(signal, graceMs),
		};
	});
	await active.start();
	assert.ok(JSON.stringify(await active.getMessages()).includes("OLD_SESSION_PROOF"));
	await active.promptAndWait("Continue the restored session", undefined, 30000);
	assert.ok(JSON.stringify(await active.getMessages()).includes("UPGRADED_SESSION_PROOF"));
	await active.stop();
	let negotiatedV2 = false;
	for await (const frame of readJsonl<RpcReadyFrame | RpcResponse>(handshake)) {
		if (frame.type === "ready")
			assert.ok(frame.supportedProtocolVersions?.includes(2), "candidate ready frame must offer RPC v2");
		if (frame.type === "response" && frame.command === "negotiate_protocol" && frame.success)
			negotiatedV2 = frame.data.protocolVersion === 2;
	}
	assert.ok(negotiatedV2, "candidate must negotiate RPC v2");
	// Verify only a clean pre-upgrade snapshot rollback, never claim reverse-schema migration.
	phase = "rollback";
	active = new RpcClient({
		command: [previous],
		cwd,
		env: { ...env, SCIENT_AGENT_ROOT: path.join(root, "pre-upgrade-state") },
		provider: "alignment-proof",
		model: "proof",
		args: [
			"--no-extensions",
			"--session",
			oldState.sessionFile!.replace(state, path.join(root, "pre-upgrade-state")),
		],
	});
	await active.start();
	assert.ok(JSON.stringify(await active.getMessages()).includes("OLD_SESSION_PROOF"));
	await active.stop();
	phase = "native";
	active = client(candidate);
	const children: Array<{ id: string; status: string }> = [];
	active.onSubagentLifecycle(receipt => children.push({ id: receipt.id, status: receipt.status }));
	await active.start();
	await active.setSubagentSubscription("progress");
	await active.promptAndWait("Exercise eval, the native Skill, an artifact, and two children.", undefined, 90000);
	await active.waitForSettled(90000);
	fs.writeFileSync(
		path.join(root, "receipts.json"),
		JSON.stringify({ requests, children, messages: await active.getMessages() }, null, 2),
	);
	assert.equal(childStarts, 2);
	assert.equal(new Set(children.filter(row => row.status === "completed").map(row => row.id)).size, 2);
	assert.equal(fs.readFileSync(path.join(cwd, "alignment-artifact.txt"), "utf8"), "ARTIFACT_42");
	assert.ok(requests.some(row => row.phase === "native" && row.body.includes(sentinel)));
	assert.ok(requests.filter(row => row.child).every(row => row.tools.includes("bash")));
	await active.stop();
	active = undefined;
	phase = "desktop";
	const desktopFrames = await desktopWire();
	fs.writeFileSync(
		path.join(root, "desktop-wire.json"),
		JSON.stringify({ frames: desktopFrames, requests: requests.filter(row => row.phase === "desktop") }, null, 2),
	);
	console.log(
		JSON.stringify({
			passed: [
				"candidate-rpc-v2-negotiation",
				"old-session-resume-and-continue",
				"pre-upgrade-snapshot-rollback",
				"native-skill-text",
				"native-js-eval-computed-42",
				"shell-artifact",
				"two-overlapping-completed-children",
				"desktop-0.6.34-runtime-info",
				"desktop-0.6.34-host-tools",
				"desktop-0.6.34-ask-card-answer",
				"desktop-0.6.34-terminal-settlement",
			],
			childStarts,
			completedChildren: children.filter(row => row.status === "completed"),
			requests: requests.length,
			fixtureRoot: root,
		}),
	);
} finally {
	clearTimeout(guard);
	await active?.stop();
	server.stop(true);
}
