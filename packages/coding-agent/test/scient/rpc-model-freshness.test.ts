import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { STARTUP_MODEL_CACHE_PROVIDER_IDS } from "../../src/config/model-provider-discovery";

interface CatalogResult {
	models: { id: string; provider: string }[];
	freshness: { lastSuccessAt: string | null; pending: boolean; error: string | null };
}
test("real RPC refresh discovers a new warm-cache model and preserves it after provider failure", async () => {
	const dir = await mkdtemp(join(tmpdir(), "scient-rpc-freshness-"));
	let ids = ["first"];
	let fail = false;
	let requests = 0;
	let gate: Promise<void> | undefined;
	let entered: (() => void) | undefined;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			requests++;
			entered?.();
			if (gate) await gate;
			return fail
				? new Response("synthetic failure", { status: 503 })
				: Response.json({ data: ids.map(id => ({ id })) });
		},
	});
	const binary = process.env.SCIENT_AGENT_RPC_TEST_BINARY;
	await mkdir(join(dir, "agent"));
	const command = binary ? [binary] : [process.execPath, resolve(import.meta.dir, "../../src/cli.ts")];
	await Bun.write(
		join(dir, "agent", "config.yml"),
		JSON.stringify({ disabledProviders: [...STARTUP_MODEL_CACHE_PROVIDER_IDS, "ollama", "llama.cpp", "lm-studio"] }),
	);
	await Bun.write(
		join(dir, "agent", "models.yml"),
		JSON.stringify({
			providers: {
				"rpc-freshness": {
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					api: "openai-completions",
					apiKey: "synthetic",
					discovery: { type: "openai-models-list" },
				},
			},
		}),
	);
	const proc = Bun.spawn([...command, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills"], {
		cwd: dir,
		env: { PATH: process.env.PATH, SCIENT_AGENT_ROOT: dir, TERM: "dumb" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = new Response(proc.stderr).text();
	const waiters = new Map<string, { resolve: (value: CatalogResult) => void; reject: (error: Error) => void }>();
	let sequence = 0;
	void proc.exited.then(async code => {
		const errors = await stderr;
		for (const waiter of waiters.values()) waiter.reject(new Error(`RPC exited ${code}: ${errors}`));
	});
	const output = (async () => {
		let buffer = "";
		for await (const bytes of proc.stdout) {
			buffer += new TextDecoder().decode(bytes);
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (!line.trim()) continue;
				const frame = JSON.parse(line);
				const waiter = waiters.get(frame.id);
				if (frame.type === "response" && waiter) {
					waiters.delete(frame.id);
					if (frame.success) waiter.resolve(frame.data);
					else waiter.reject(new Error(frame.error));
				}
			}
		}
	})();
	async function rpc(type: string, force?: boolean): Promise<CatalogResult> {
		const id = String(++sequence);
		const result = Promise.withResolvers<CatalogResult>();
		waiters.set(id, result);
		proc.stdin.write(`${JSON.stringify({ type, id, ...(force === undefined ? {} : { force }) })}\n`);
		await proc.stdin.flush();
		const timer = setTimeout(() => result.reject(new Error(`RPC ${type} timed out`)), 30000);
		try {
			return await result.promise;
		} finally {
			clearTimeout(timer);
			waiters.delete(id);
		}
	}
	try {
		const first = await rpc("refresh_models", true);
		expect(first.models.some(m => m.provider === "rpc-freshness" && m.id === "first")).toBe(true);
		expect(first.freshness.error).toBeNull();
		const count = requests;
		ids = ["first", "new-model"];
		const warm = await rpc("get_available_models");
		expect(warm.models.some(m => m.id === "new-model")).toBe(false);
		expect(requests).toBe(count);
		const release = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		gate = release.promise;
		entered = started.resolve;
		const before = requests;
		const a = rpc("refresh_models", true);
		const b = rpc("refresh_models", true);
		await started.promise;
		const pending = await rpc("get_available_models");
		expect(pending.freshness.pending).toBe(true);
		release.resolve();
		const [fresh] = await Promise.all([a, b]);
		expect(requests).toBe(before + 1);
		gate = undefined;
		entered = undefined;
		expect(fresh.models.some(m => m.id === "new-model")).toBe(true);
		expect(fresh.freshness.lastSuccessAt).not.toBeNull();
		fail = true;
		const failed = await rpc("refresh_models", true);
		expect(failed.models.some(m => m.id === "new-model")).toBe(true);
		expect(failed.freshness.error).not.toBeNull();
		expect(failed.freshness.lastSuccessAt).toBe(fresh.freshness.lastSuccessAt);
	} finally {
		proc.kill();
		await proc.exited;
		await output;
		await stderr;
		server.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
}, 45000);

test("real RPC startup hydration cannot execute a cold OpenRouter command credential", async () => {
	const dir = await mkdtemp(join(tmpdir(), "scient-rpc-command-startup-"));
	await mkdir(join(dir, "agent"));
	const marker = join(dir, "command-ran");
	await Bun.write(
		join(dir, "agent/config.yml"),
		JSON.stringify({
			disabledProviders: STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(provider => provider !== "openrouter"),
		}),
	);
	await Bun.write(
		join(dir, "agent/models.yml"),
		JSON.stringify({
			providers: {
				openrouter: { apiKey: `!printf ran > '${marker}'; printf synthetic`, baseUrl: "http://127.0.0.1:1/v1" },
			},
		}),
	);
	const command = process.env.SCIENT_AGENT_RPC_TEST_BINARY
		? [process.env.SCIENT_AGENT_RPC_TEST_BINARY]
		: [process.execPath, resolve(import.meta.dir, "../../src/cli.ts")];
	const proc = Bun.spawn([...command, "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills"], {
		cwd: dir,
		env: { PATH: process.env.PATH, SCIENT_AGENT_ROOT: dir, TERM: "dumb" },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const errors = new Response(proc.stderr).text();
	const ready = Promise.withResolvers<void>();
	void proc.exited.then(async code => ready.reject(new Error(`startup exited ${code}: ${await errors}`)));
	const output = (async () => {
		let buffer = "";
		for await (const chunk of proc.stdout) {
			buffer += new TextDecoder().decode(chunk);
			let at: number;
			while ((at = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, at);
				buffer = buffer.slice(at + 1);
				if (line.trim() && JSON.parse(line).type === "ready") ready.resolve();
			}
		}
	})();
	const timer = setTimeout(() => ready.reject(new Error("startup readiness timed out")), 15000);
	try {
		await ready.promise;
		expect(await Bun.file(marker).exists()).toBe(false);
	} finally {
		clearTimeout(timer);
		proc.kill();
		await proc.exited;
		await output;
		await errors;
		await rm(dir, { recursive: true, force: true });
	}
}, 20000);

test("real CLI api-key overrides isolate custom Codex catalogs across launches", async () => {
	const dir = await mkdtemp(join(tmpdir(), "scient-rpc-codex-bearer-"));
	await mkdir(join(dir, "agent"));
	let rejectB = true;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const a = request.headers.get("authorization") === "Bearer key-a";
			return !a && rejectB
				? new Response("temporary", { status: 503 })
				: Response.json({ models: [{ slug: a ? "cli-a-only" : "cli-b-only", supported_in_api: true }] });
		},
	});
	await Bun.write(
		join(dir, "agent/config.yml"),
		JSON.stringify({
			disabledProviders: STARTUP_MODEL_CACHE_PROVIDER_IDS.filter(provider => provider !== "openai-codex"),
		}),
	);
	await Bun.write(
		join(dir, "agent/models.yml"),
		JSON.stringify({
			providers: { "openai-codex": { baseUrl: `http://127.0.0.1:${server.port}`, api: "openai-codex-responses" } },
		}),
	);
	async function launch(key: string, force: boolean): Promise<CatalogResult> {
		const command = process.env.SCIENT_AGENT_RPC_TEST_BINARY
			? [process.env.SCIENT_AGENT_RPC_TEST_BINARY]
			: [process.execPath, resolve(import.meta.dir, "../../src/cli.ts")];
		const proc = Bun.spawn(
			[
				...command,
				"--mode",
				"rpc",
				"--provider",
				"openai-codex",
				"--api-key",
				key,
				"--model",
				"gpt-6.1-sol",
				"--no-session",
				"--no-extensions",
				"--no-skills",
			],
			{
				cwd: dir,
				env: { PATH: process.env.PATH, SCIENT_AGENT_ROOT: dir, TERM: "dumb" },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const errors = new Response(proc.stderr).text();
		const response = Promise.withResolvers<CatalogResult>();
		void proc.exited.then(async code => response.reject(new Error(`CLI exited ${code}: ${await errors}`)));
		const output = (async () => {
			let buffer = "";
			for await (const chunk of proc.stdout) {
				buffer += new TextDecoder().decode(chunk);
				let at: number;
				while ((at = buffer.indexOf("\n")) >= 0) {
					const line = buffer.slice(0, at);
					buffer = buffer.slice(at + 1);
					if (!line.trim()) continue;
					const frame = JSON.parse(line);
					if (frame.type === "response" && frame.id === "test") {
						if (frame.success) response.resolve(frame.data);
						else response.reject(new Error(frame.error));
					}
				}
			}
		})();
		proc.stdin.write(`${JSON.stringify({ type: "refresh_models", force, id: "test" })}\n`);
		await proc.stdin.flush();
		const timer = setTimeout(() => response.reject(new Error("CLI bearer discovery timed out")), 20000);
		try {
			return await response.promise;
		} finally {
			clearTimeout(timer);
			proc.kill();
			await proc.exited;
			await output;
			await errors;
		}
	}
	try {
		const a = await launch("key-a", true);
		expect(a.models.some(model => model.id === "cli-a-only")).toBe(true);
		const b = await launch("key-b", false);
		expect(b.models.some(model => model.id === "cli-a-only")).toBe(false);
		rejectB = false;
		const fresh = await launch("key-b", true);
		expect(fresh.models.some(model => model.id === "cli-b-only")).toBe(true);
		expect(fresh.models.some(model => model.id === "cli-a-only")).toBe(false);
	} finally {
		server.stop(true);
		await rm(dir, { recursive: true, force: true });
	}
}, 65000);
