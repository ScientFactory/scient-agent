/**
 * Subcommands that hand a typed request to agents without a session of their own (`cleanse`, `commit`): the
 * user's and the host's UserPromptSubmit hooks judge it once, before any model sees it. Runs the real command
 * in a temporary home against a stand-in model server.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { agentPluginSchemaId } from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-versions";
import { PLUGIN_DATA_DIRS_ENV } from "@oh-my-pi/pi-coding-agent/scient/plugin-data-dirs";
import { DISABLE_PLUGIN_HOOKS_ENV } from "@oh-my-pi/pi-coding-agent/scient/plugin-hooks";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeFiles } from "../helpers/tcodingagen30-discovery-plugins";
import { until } from "./helpers/hook-session";

setDefaultTimeout(120_000);

const REFUSED = "SECRET-PLAN";
const REASON = "Keep plans out.";
const CLI = path.join(import.meta.dir, "..", "..", "src", "cli.ts");

const temp = TempDir.createSync("plugin-hook-commands-");
const home = path.join(temp.path(), "home");
const project = path.join(temp.path(), "project");
const guard = path.join(home, "guard");
const judgedFile = path.join(temp.path(), "judged.jsonl");

/** Bodies of the requests that reached the stand-in model. */
const requests: string[] = [];
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(req) {
		const body = await req.text();
		if (!req.url.endsWith("/chat/completions")) return Response.json({ data: [] });
		requests.push(body);
		const chunk = (delta: object, finish_reason: string | null) =>
			`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
		return new Response(
			`${chunk({ role: "assistant", content: "done" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
			{
				headers: { "content-type": "text/event-stream" },
			},
		);
	},
});

beforeAll(async () => {
	await writeFiles(path.join(home, ".scient-agent", "agent"), {
		"models.yml": [
			"providers:",
			"  mock:",
			`    baseUrl: http://127.0.0.1:${server.port}/v1`,
			"    apiKey: test",
			"    api: openai-completions",
			"    models:",
			"      - {id: m, name: m, reasoning: false, input: [text], contextWindow: 128000, maxTokens: 4096}",
		].join("\n"),
	});
	await writeFiles(guard, {
		"plugin.json": JSON.stringify({ $schema: agentPluginSchemaId("1.1.0", "plugin"), name: "guard" }),
		"hooks.json": JSON.stringify({
			$schema: agentPluginSchemaId("1.1.0", "hooks"),
			hooks: { UserPromptSubmit: [{ command: "bun", args: [path.join(guard, "judge.ts")] }] },
		}),
		"judge.ts": `
			import { appendFileSync } from "node:fs";
			const { prompt } = JSON.parse(await Bun.stdin.text());
			appendFileSync(${JSON.stringify(judgedFile)}, JSON.stringify(prompt) + "\\n");
			const verdict = prompt.includes(${JSON.stringify(REFUSED)})
				? { decision: "deny", reason: ${JSON.stringify(REASON)} }
				: { additional_context: "Mind the budget." };
			process.stdout.write(JSON.stringify(verdict));
		`,
	});
	await writeFiles(project, { "a.txt": "a" });
	await Bun.$`git init -q && git add a.txt`.cwd(project).quiet();
});
afterAll(async () => {
	await server.stop(true);
	temp.removeSync();
});

const run = (...args: string[]) => {
	requests.length = 0;
	const { [DISABLE_PLUGIN_HOOKS_ENV]: _off, ...env } = process.env;
	const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
	return Bun.spawn([process.execPath, CLI, ...args], {
		cwd: project,
		env: {
			...env,
			HOME: home,
			USERPROFILE: home,
			// The hook's command is a bare name.
			[pathKey]: `${path.dirname(process.execPath)}${path.delimiter}${env[pathKey] ?? ""}`,
			[PLUGIN_DATA_DIRS_ENV]: JSON.stringify({ [guard]: path.join(home, "guard-data") }),
		},
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
	});
};
/** What the hook saw since the last call. */
const judged = async (): Promise<string[]> => {
	const lines = (await Bun.file(judgedFile).exists()) ? (await Bun.file(judgedFile).text()).trim().split("\n") : [];
	await fs.rm(judgedFile, { force: true });
	return lines.map(line => JSON.parse(line));
};

describe("a request typed for a standalone command", () => {
	it.each([
		["cleanse", ["cleanse", "--model", "mock/m", REFUSED]],
		["commit", ["commit", "--dry-run", "--no-changelog", "--model", "mock/m", "--context", REFUSED]],
	])("reaches no model by `%s` when a hook refuses it", async (_name, args) => {
		const child = run(...args);
		const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
		expect(requests).toEqual([]);
		expect(await judged()).toEqual([REFUSED]);
		expect(stderr).toContain(REASON);
		expect(code).toBe(1);
	});

	it("reaches the agents of `cleanse` with the hook's context, judged once", async () => {
		const child = run("cleanse", "--model", "mock/m", "fix the types");
		await until(() => requests.length > 0, "the discovery agent's request");
		child.kill();
		await child.exited;
		expect(requests[0]).toContain("fix the types");
		expect(requests[0]).toContain("Mind the budget.");
		expect(await judged()).toEqual(["fix the types"]);
	});
});
