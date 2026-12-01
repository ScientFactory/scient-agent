#!/usr/bin/env bun
/**
 * Checks that a built Scient Agent starts in time and keeps answering its host
 * while it starts, under the environment Scient Desktop launches it with:
 * Claude and Codex plugin sources on and a Codex config present. It launches
 * twice in one home: first as Desktop's runtime qualification does (no skills,
 * tools or session, so plugins stay unloaded), then as a Desktop conversation
 * does (plugins enabled) in the home the first launch set up.
 * Desktop gives up on an agent that is not ready in time or stops answering.
 *
 *   bun scripts/scient/responsiveness-check.ts <path-to-scient-agent>
 */
import { removeScratch } from "./lib/scratch";
import { within } from "./lib/within";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const executable = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
if (!executable || !fs.existsSync(executable)) {
	console.error("usage: bun scripts/scient/responsiveness-check.ts <path-to-scient-agent>");
	process.exit(2);
}

/** After `ready`: this many `get_state` requests, this far apart, each answered within the limit. */
const SAMPLES = 24;
const SAMPLE_EVERY_MS = 250;
const MAX_ANSWER_MS = 2_000;
/** Variables Windows programs need that Desktop passes through. */
const PASSED_THROUGH = ["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"];

const STUB_MODELS = `providers:
  scient-responsiveness:
    baseUrl: http://127.0.0.1:9/v1
    api: openai-completions
    auth: none
    models:
      - id: stub
        name: Responsiveness check stub
        input: [text]
        contextWindow: 8192
        maxTokens: 1024
`;

interface Launch {
	readonly label: string;
	readonly args: (home: string) => string[];
	readonly expectsCodexDiscovery: boolean;
	/** How long Scient Desktop waits for `ready` there. */
	readonly maxReadyMs: number;
}

const LAUNCHES: Launch[] = [
	{
		label: "Desktop's runtime qualification",
		expectsCodexDiscovery: false,
		args: () => ["--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-rules"],
		// A first launch pays for unpacking the native addon and writing the model catalog.
		maxReadyMs: 30_000,
	},
	{
		label: "a Desktop conversation",
		expectsCodexDiscovery: true,
		args: home => ["--session-dir", path.join(home, "session")],
		// Scient Desktop 0.6.34's deadline.
		maxReadyMs: 8_000,
	},
];

/** Writes the Desktop-like home both launches share. */
function prepareHome(home: string): void {
	const agentDir = path.join(home, "scient-agent", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(path.join(home, "session"), { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "config.yml"),
		"disabledProviders:\n  - ollama\n  - llama.cpp\n  - lm-studio\n",
	);
	// A model, as Desktop's qualification supplies one: without it, startup waits on online model
	// discovery, which measures the network rather than the agent.
	fs.writeFileSync(path.join(agentDir, "models.yml"), STUB_MODELS);
	fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
	fs.writeFileSync(path.join(home, ".codex", "config.toml"), "[features]\nplugins = true\n");
}

async function check(launch: Launch, home: string): Promise<string | undefined> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		LANG: process.env.LANG ?? "en_US.UTF-8",
		TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
		...Object.fromEntries(PASSED_THROUGH.flatMap(name => (process.env[name] ? [[name, process.env[name]!]] : []))),
		HOME: home,
		USERPROFILE: home,
		APPDATA: path.join(home, "AppData", "Roaming"),
		LOCALAPPDATA: path.join(home, "AppData", "Local"),
		SCIENT_AGENT_ROOT: path.join(home, "scient-agent"),
		// As Scient Desktop sets them for every Scient Agent it starts.
		SCIENT_AGENT_ENABLE_SOURCES: "claude-plugins,codex-plugins",
		SCIENT_AGENT_HOST_PAGES: "1",
		// Startup markers on stderr show that Codex plugin discovery ran.
		PI_DEBUG_STARTUP: "1",
	};
	const started = performance.now();
	const child = Bun.spawn([executable!, "--mode", "rpc-ui", "--approval-mode", "yolo", ...launch.args(home)], {
		cwd: home,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	let stderr = "";
	const stderrDone = (async () => {
		for await (const chunk of child.stderr) stderr += new TextDecoder().decode(chunk);
	})();
	const ready = Promise.withResolvers<boolean>();
	const answers = new Map<string, (frame: Record<string, unknown>) => void>();
	const stdoutDone = (async () => {
		let buffer = "";
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				try {
					const frame = JSON.parse(line) as Record<string, unknown>;
					if (frame.type === "ready") ready.resolve(true);
					if (frame.type === "response" && typeof frame.id === "string") answers.get(frame.id)?.(frame);
				} catch {}
			}
		}
	})();
	let exited = false;
	void child.exited.then(() => {
		exited = true;
		ready.resolve(false);
		for (const answer of answers.values()) answer({});
	});
	const fail = (reason: string) => `${launch.label}: ${reason}\nstderr: ${stderr.slice(-800)}`;
	try {
		const isReady = await within(ready.promise, 30_000, false);
		const readyMs = performance.now() - started;
		if (!isReady) return fail(exited ? "the agent exited before it was ready." : "no ready within 30 s.");
		if (readyMs > launch.maxReadyMs)
			return fail(`ready took ${Math.round(readyMs)} ms (at most ${launch.maxReadyMs} ms).`);
		const answerTimeoutMs = MAX_ANSWER_MS + 1_000;
		let slowest = 0;
		for (let sample = 0; sample < SAMPLES; sample++) {
			const id = `state-${sample}`;
			const reply = Promise.withResolvers<Record<string, unknown>>();
			answers.set(id, reply.resolve);
			const sent = performance.now();
			child.stdin.write(`${JSON.stringify({ id, type: "get_state" })}\n`);
			const frame = await within(reply.promise, answerTimeoutMs, undefined);
			const took = performance.now() - sent;
			slowest = Math.max(slowest, took);
			if (exited) return fail("the agent exited while it was being sampled.");
			if (frame === undefined)
				return fail(`get_state ${sample + 1} had no answer within ${Math.round(answerTimeoutMs / 1000)} s.`);
			if (frame.command !== "get_state" || frame.success !== true)
				return fail(`get_state ${sample + 1} failed: ${JSON.stringify(frame).slice(0, 300)}`);
			if (took > MAX_ANSWER_MS)
				return fail(
					`get_state ${sample + 1} took ${Math.round(took)} ms (at most ${MAX_ANSWER_MS} ms): something blocks the agent's event loop.`,
				);
			if (sample + 1 < SAMPLES) await Bun.sleep(SAMPLE_EVERY_MS);
		}
		if (exited) return fail("the agent exited while it was being sampled.");
		const startedDiscovery = /capability:(?:mcps|skills):codex-plugins:start/.test(stderr);
		if (launch.expectsCodexDiscovery && !startedDiscovery)
			return fail("Codex plugin discovery never ran in the conversation.");
		if (!launch.expectsCodexDiscovery && startedDiscovery)
			return fail("Codex plugin discovery ran in the restricted qualification session.");
		// On Windows the discovery asks Windows where Codex's policy is; that lookup must have run.
		if (
			launch.expectsCodexDiscovery &&
			process.platform === "win32" &&
			!stderr.includes("codex-plugins:windows-policy:spawned")
		) {
			const policyLines = stderr.match(/codex-plugins:windows-policy:[^\n]+/g)?.join("; ") ?? "none";
			return fail(
				`the Windows policy lookup never ran (ready=${Math.round(readyMs)}ms, slowest=${Math.round(slowest)}ms, exited=${exited}, events=${policyLines}).`,
			);
		}
		// The runners carry no Codex policy, so a working lookup answers; a broken one fails closed unseen.
		// It runs in the background and may outlast the sampling on a cold machine.
		if (launch.expectsCodexDiscovery && process.platform === "win32") {
			const outcome = /codex-plugins:windows-policy:(answered|unanswered)/;
			const waitStarted = performance.now();
			for (let waited = 0; !outcome.test(stderr) && waited < 45_000 && !exited; waited += 250) await Bun.sleep(250);
			if (!stderr.includes("codex-plugins:windows-policy:answered")) {
				const policyLines = stderr.match(/codex-plugins:windows-policy:[^\n]+/g)?.join("; ") ?? "no outcome";
				return fail(
					`the Windows policy lookup gave no usable answer after ${Math.round(performance.now() - waitStarted)}ms (ready=${Math.round(readyMs)}ms, slowest=${Math.round(slowest)}ms, exited=${exited}; events: ${policyLines}).`,
				);
			}
		}
		child.stdin.end();
		const code = await within(child.exited, 15_000, "running" as const);
		if (code !== 0)
			return fail(
				code === "running" ? "the agent did not exit after stdin closed." : `the agent exited with code ${code}.`,
			);
		console.log(
			`${launch.label}: ready in ${Math.round(readyMs)} ms; the slowest of ${SAMPLES} get_state answers took ${Math.round(slowest)} ms.`,
		);
		return undefined;
	} finally {
		child.stdin.end();
		if (
			!(await within(
				child.exited.then(() => true),
				15_000,
				false,
			))
		)
			child.kill("SIGKILL");
		await child.exited;
		await Promise.all([stdoutDone, stderrDone]);
	}
}

const failures: string[] = [];
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "scient-agent-responsiveness-"));
try {
	const home = path.join(scratch, "home");
	prepareHome(home);
	for (const launch of LAUNCHES) {
		const failure = await check(launch, home);
		if (failure) failures.push(failure);
	}
} finally {
	const held = removeScratch(scratch);
	if (held) failures.push(held);
}
if (failures.length > 0) {
	console.error(failures.join("\n\n"));
	process.exit(1);
}
console.log("Responsiveness check passed.");
