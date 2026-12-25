import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { Database } from "bun:sqlite";
import {
	readModelCache,
	writeModelCache,
	writeModelCacheAsync,
	retainModelCacheConnection,
} from "@oh-my-pi/pi-catalog/model-cache";
import { expect, test, vi } from "bun:test";
import { withoutCommandCredentials, withDiscoveryCredentials } from "../../src/scient/discovery-credentials";
import { resolveConfigValue, invalidateCommandConfig } from "../../src/config/resolve-config-value";
import { Settings } from "../../src/config/settings";
import { ModelRegistry } from "../../src/config/model-registry";
import { modelFreshness, refreshModels } from "../../src/scient/model-freshness";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { providerIds, testModel, useRegistryFixture } from "../helpers/t-model-3";

const fx = useRegistryFixture("scient-model-freshness-");
function setup() {
	let ids = ["first"];
	let calls = 0;
	let fail = false;
	const registry = new ModelRegistry(fx.auth, fx.dir.join("models.yml"), {
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
		fetch: async () => {
			throw new Error("offline");
		},
	});
	registry.registerProvider(
		"freshness-test",
		{
			baseUrl: "https://example.invalid/v1",
			api: "openai-completions",
			apiKey: "synthetic",
			fetchDynamicModels: async () => {
				calls++;
				if (fail) throw new Error("synthetic discovery failure");
				return ids.map(id => ({
					id,
					name: id,
					contextWindow: 128000,
					maxTokens: 8192,
					input: ["text"] as const,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				}));
			},
		},
		"ext://freshness",
	);
	return {
		registry,
		calls: () => calls,
		setIds: (next: string[]) => {
			ids = next;
		},
		fail: () => {
			fail = true;
		},
	};
}

test("forced refresh discovers new models under a warm cache, coalesces and retains last good on failure", async () => {
	const f = setup();
	const initial = await refreshModels(f.registry);
	expect(initial.error).toBeNull();
	expect(initial.lastSuccessAt).not.toBeNull();
	expect(providerIds(f.registry, "freshness-test")).toContain("first");
	const before = f.calls();
	f.setIds(["first", "new-model"]);
	const a = refreshModels(f.registry);
	const b = refreshModels(f.registry);
	expect(modelFreshness(f.registry).pending).toBe(true);
	await Promise.all([a, b]);
	expect(f.calls()).toBe(before + 1);
	expect(providerIds(f.registry, "freshness-test")).toContain("new-model");
	const good = f.registry.getProviderDiscoveryState("freshness-test")?.fetchedAt;
	f.fail();
	const failed = await refreshModels(f.registry);
	expect(providerIds(f.registry, "freshness-test")).toContain("new-model");
	expect(failed.error).not.toBeNull();
	expect(failed.pending).toBe(false);
	expect(f.registry.getProviderDiscoveryState("freshness-test")?.fetchedAt).toBe(good);
});

test("passive picker-open revalidation keeps a fresh roster and does not repeatedly discover", async () => {
	const f = setup();
	await refreshModels(f.registry);
	const before = f.calls();
	await refreshModels(f.registry, false);
	await refreshModels(f.registry, false);
	expect(f.calls()).toBe(before);
});

test("profile registries do not share pending refresh or status", async () => {
	const first = setup();
	await refreshModels(first.registry);
	first.fail();
	await refreshModels(first.registry);
	const second = new ModelRegistry(fx.auth, fx.dir.join("other-profile/models.yml"));
	expect(modelFreshness(first.registry).error).not.toBeNull();
	expect(modelFreshness(second)).toEqual({ lastSuccessAt: null, pending: false, error: null });
});

test("an explicit request arriving during passive revalidation still forces discovery", async () => {
	const f = setup();
	await refreshModels(f.registry);
	const before = f.calls();
	f.setIds(["new-after-open"]);
	const gate = Promise.withResolvers<void>();
	const original = f.registry.refreshIfStale.bind(f.registry);
	const spy = vi.spyOn(f.registry, "refreshIfStale").mockImplementation(async () => {
		await gate.promise;
		return original();
	});
	try {
		const passive = refreshModels(f.registry, false);
		const explicit = refreshModels(f.registry, true);
		gate.resolve();
		await Promise.all([passive, explicit]);
		expect(f.calls()).toBe(before + 1);
		expect(providerIds(f.registry, "freshness-test")).toContain("new-after-open");
		expect(modelFreshness(f.registry).pending).toBe(false);
	} finally {
		spy.mockRestore();
	}
});

test("reopening a profile reads the prior remote timestamp, including after failed discovery", async () => {
	const first = setup();
	const success = await refreshModels(first.registry);
	expect(success.lastSuccessAt).not.toBeNull();
	const fetched = first.registry.getProviderDiscoveryState("freshness-test")?.fetchedAt;
	const reopened = setup();
	await reopened.registry.refresh("offline");
	const cached = await refreshModels(reopened.registry, false);
	expect(reopened.calls()).toBe(0);
	expect(reopened.registry.getProviderDiscoveryState("freshness-test")?.fetchedAt).toBe(fetched);
	expect(cached.lastSuccessAt).toBe(success.lastSuccessAt);
	reopened.fail();
	const failed = await refreshModels(reopened.registry, true);
	expect(failed.error).not.toBeNull();
	expect(failed.lastSuccessAt).toBe(success.lastSuccessAt);
});

test("passive discovery never executes cold command keys or headers while explicit resolution stays available", async () => {
	const marker = fx.dir.join("command-ran");
	const command = `!printf ran > '${marker}'; printf synthetic-key`;
	invalidateCommandConfig(command);
	expect(await withoutCommandCredentials(() => resolveConfigValue(command))).toBeUndefined();
	expect(await Bun.file(marker).exists()).toBe(false);
	await Promise.all([withoutCommandCredentials(() => resolveConfigValue(command)), resolveConfigValue(command)]);
	expect(await Bun.file(marker).text()).toBe("ran");
});

test("absent default optional local providers do not fail a successful native catalog", async () => {
	const registry = new ModelRegistry(fx.auth, fx.dir.join("defaults.yml"), {
		fetch: async () => {
			throw new Error("offline");
		},
	});
	registry.registerProvider(
		"freshness-test",
		{
			baseUrl: "https://example.invalid",
			api: "openai-completions",
			apiKey: "synthetic",
			fetchDynamicModels: async () => [
				{
					id: "default-local-check",
					name: "default-local-check",
					contextWindow: 128000,
					maxTokens: 8192,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		},
		"ext://freshness",
	);
	const result = await refreshModels(registry, true);
	expect(result.error).toBeNull();
	expect(result.lastSuccessAt).not.toBeNull();
});

test("native Codex failure retains successful time across restart and removing an account drops its roster", async () => {
	const credential = (id: string) => ({
		type: "oauth" as const,
		accountId: id,
		access: `token-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 3600000,
	});
	await fx.auth.credentials.set("openai-codex", [credential("account-a"), credential("account-b")]);
	let failing = false;
	const open = () =>
		new ModelRegistry(fx.auth, fx.dir.join("codex-models.yml"), {
			settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
			fetch: async (input, init) => {
				if (!String(input).includes("/models")) return new Response("not used", { status: 404 });
				if (failing) return new Response("temporary", { status: 503 });
				const account = new Headers(init?.headers).get("chatgpt-account-id");
				return Response.json({
					models: [
						{ slug: account === "account-a" ? "account-a-only" : "account-b-only", supported_in_api: true },
					],
				});
			},
		});
	const first = open();
	await first.refreshProvider("openai-codex", "online");
	expect(providerIds(first, "openai-codex")).toContain("account-a-only");
	expect(providerIds(first, "openai-codex")).toContain("account-b-only");
	const good = first.getProviderDiscoveryState("openai-codex")?.fetchedAt;
	expect(good).toBeDefined();
	failing = true;
	await first.refreshProvider("openai-codex", "online");
	expect(modelFreshness(first).error).not.toBeNull();
	expect(providerIds(first, "openai-codex")).toContain("account-a-only");
	const reopened = open();
	await reopened.refreshProvider("openai-codex", "offline");
	expect(reopened.getProviderDiscoveryState("openai-codex")?.fetchedAt).toBe(good);
	await fx.auth.credentials.set("openai-codex", [credential("account-b")]);
	expect(modelFreshness(first).lastSuccessAt).toBeNull();
	expect(first.getAvailable().map(model => model.id)).not.toContain("account-a-only");
	expect(first.find("openai-codex", "account-a-only")).toBeUndefined();
	await first.refresh("offline");
	expect(providerIds(first, "openai-codex")).not.toContain("account-a-only");
	const onlyB = open();
	await onlyB.refreshProvider("openai-codex", "offline");
	expect(providerIds(onlyB, "openai-codex")).not.toContain("account-a-only");
	failing = false;
	await onlyB.refreshProvider("openai-codex", "online");
	expect(providerIds(onlyB, "openai-codex")).toContain("account-b-only");
	expect(providerIds(onlyB, "openai-codex")).not.toContain("account-a-only");
});

test("startup background discovery and endpoint probing cannot run cold helper commands", async () => {
	const marker = fx.dir.join("background-command-ran");
	const command = `!printf ran > '${marker}'; printf synthetic-key`;
	await Bun.write(
		fx.dir.join("passive.yml"),
		JSON.stringify({
			providers: {
				passive: {
					api: "openai-completions",
					baseUrl: "https://passive.invalid/v1",
					apiKey: command,
					headers: { "X-Secret": command },
					discovery: { type: "openai-models-list" },
				},
			},
		}),
	);
	const registry = new ModelRegistry(fx.auth, fx.dir.join("passive.yml"), {
		fetch: async () => Response.json({ data: [{ id: "passive-model" }] }),
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
	});
	registry.refreshInBackground("online");
	await registry.awaitBackgroundRefresh();
	expect(await Bun.file(marker).exists()).toBe(false);
	await refreshModels(registry, true);
	expect(await Bun.file(marker).text()).toBe("ran");
});

test("native Codex custom endpoint cache follows the effective runtime bearer and defers unknown identity", async () => {
	const file = fx.dir.join("bearer-models.yml");
	await Bun.write(
		file,
		JSON.stringify({
			providers: { "openai-codex": { baseUrl: "https://custom-codex.invalid", api: "openai-codex-responses" } },
		}),
	);
	const open = () =>
		new ModelRegistry(fx.auth, file, {
			fetch: async (_input, init) =>
				Response.json({
					models: [
						{
							slug:
								new Headers(init?.headers).get("authorization") === "Bearer key-a"
									? "bearer-a-only"
									: "bearer-b-only",
							supported_in_api: true,
						},
					],
				}),
		});
	fx.auth.keys.setRuntime("openai-codex", "key-a");
	const a = open();
	await a.refreshProvider("openai-codex", "online");
	expect(providerIds(a, "openai-codex")).toContain("bearer-a-only");
	fx.auth.keys.setRuntime("openai-codex", "key-b");
	const b = open();
	expect(providerIds(b, "openai-codex")).not.toContain("bearer-a-only");
	await b.hydrateCredentialScopedModelCaches(new Set(["openai-codex"]));
	expect(providerIds(b, "openai-codex")).not.toContain("bearer-a-only");
	await b.refreshProvider("openai-codex", "online");
	expect(providerIds(b, "openai-codex")).toContain("bearer-b-only");
	const again = open();
	await again.hydrateCredentialScopedModelCaches(new Set(["openai-codex"]));
	expect(providerIds(again, "openai-codex")).toContain("bearer-b-only");
	expect(providerIds(again, "openai-codex")).not.toContain("bearer-a-only");
});

test("previously available optional Ollama keeps its roster but reports an outage and startup success time", async () => {
	let failed = false;
	const file = fx.dir.join("local.yml");
	const open = () =>
		new ModelRegistry(fx.auth, file, {
			fetch: async () => {
				if (failed) throw new Error("offline");
				return Response.json({
					models: [
						{
							name: "retained-local",
							model: "retained-local",
							details: { family: "llama", parameter_size: "1B" },
						},
					],
				});
			},
		});
	const registry = open();
	await registry.refreshProvider("ollama", "online", { refreshCommandCredentials: true });
	expect(providerIds(registry, "ollama")).toContain("retained-local");
	const good = registry.getProviderDiscoveryState("ollama")?.fetchedAt;
	expect(good).toBeDefined();
	failed = true;
	await registry.refreshProvider("ollama", "online", { refreshCommandCredentials: true });
	expect(providerIds(registry, "ollama")).toContain("retained-local");
	expect(modelFreshness(registry).error).not.toBeNull();
	const reopened = open();
	reopened.getAll("all");
	expect(reopened.getProviderDiscoveryState("ollama")?.fetchedAt).toBe(good);
});

test("legacy authoritative cache timestamps survive upgrade and scalar-only cross-process refresh", async () => {
	const dbPath = fx.dir.join("legacy-models.db");
	const at = Date.now() - 60000;
	writeModelCache(
		"legacy-provider",
		at,
		[testModel({ id: "legacy-row", provider: "legacy-provider" })],
		true,
		"legacy-fingerprint",
		dbPath,
	);
	using _connection = retainModelCacheConnection(dbPath);
	using db = new Database(dbPath);
	db.run("DELETE FROM scient_model_cache_success");
	const legacy = readModelCache("legacy-provider", 3600000, Date.now, dbPath);
	expect(legacy?.successfulAt).toBe(at);
	const newer = at + 1000;
	const modulePath = new URL("../../../catalog/src/model-cache.ts", import.meta.url).pathname;
	// Run a real second writer, preserving payload bytes while refreshing the success scalar.
	const source = `import {readModelCache,writeModelCache} from ${JSON.stringify(modulePath)}; const db=process.env.CACHE_DB; const row=readModelCache('legacy-provider',3600000,Date.now,db); writeModelCache('legacy-provider',${newer},row.models,true,row.staticFingerprint,db);`;
	const child = Bun.spawn([process.execPath, "-e", source], {
		env: { ...process.env, CACHE_DB: dbPath },
		stdout: "pipe",
		stderr: "pipe",
	});
	const errors = new Response(child.stderr).text();
	expect(await child.exited).toBe(0);
	expect(await errors).toBe("");
	expect(readModelCache("legacy-provider", 3600000, Date.now, dbPath)?.successfulAt).toBe(newer);
	// A failed retry changes freshness/backoff while the prior success stays fixed.
	writeModelCache("legacy-provider", newer + 1000, legacy!.models, false, "legacy-fingerprint", dbPath);
	const failed = readModelCache("legacy-provider", 3600000, Date.now, dbPath);
	expect(failed?.updatedAt).toBe(newer + 1000);
	expect(failed?.successfulAt).toBe(newer);
});

test("every public discovery boundary overrides inherited explicit permission while requests and explicit refresh still resolve", async () => {
	const marker = fx.dir.join("public-command");
	const command = `!printf ran > '${marker}'; printf synthetic`;
	const file = fx.dir.join("boundaries.yml");
	await Bun.write(
		file,
		JSON.stringify({
			providers: {
				boundary: {
					api: "openai-completions",
					baseUrl: "https://boundary.invalid",
					apiKey: command,
					headers: { "X-Key": command },
					discovery: { type: "openai-models-list" },
				},
			},
		}),
	);
	const registry = new ModelRegistry(fx.auth, file, {
		fetch: async () => Response.json({ data: [{ id: "boundary-model" }] }),
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
	});
	for (const run of [
		() => registry.refresh("online"),
		() => registry.refreshProvider("boundary", "online"),
		() => registry.refreshDiscoverableProviders(["boundary"], "online"),
		() => registry.refreshRuntimeProviders("online"),
		() => registry.hydrateCredentialScopedModelCaches(),
		() => registry.createStartupModelCacheHydrator()(),
	]) {
		invalidateCommandConfig(command);
		await withDiscoveryCredentials(true, run);
		expect(await Bun.file(marker).exists()).toBe(false);
	}
	expect(await registry.getApiKeyForProvider("boundary")).toBe("synthetic");
	expect(await Bun.file(marker).text()).toBe("ran");
	invalidateCommandConfig(command);
	await withoutCommandCredentials(() =>
		registry.refreshProvider("boundary", "online", { refreshCommandCredentials: true }),
	);
	expect(await Bun.file(marker).text()).toBe("ran");
});

test("live effective Codex bearer change cannot retain another identity's roster or success time", async () => {
	const file = fx.dir.join("live-bearer.yml");
	await Bun.write(
		file,
		JSON.stringify({
			providers: { "openai-codex": { baseUrl: "https://live-codex.invalid", api: "openai-codex-responses" } },
		}),
	);
	let failed = false;
	const registry = new ModelRegistry(fx.auth, file, {
		fetch: async () =>
			failed
				? new Response("offline", { status: 503 })
				: Response.json({ models: [{ slug: "only-for-a", supported_in_api: true }] }),
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
	});
	registry.registerProvider(
		"unrelated",
		{
			api: "openai-completions",
			apiKey: "fixture",
			baseUrl: "https://unrelated.invalid",
			models: [
				{
					id: "preserved",
					name: "preserved",
					contextWindow: 128000,
					maxTokens: 8192,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		},
		"ext://unrelated",
	);
	fx.auth.keys.setRuntime("openai-codex", "live-a");
	await registry.refreshProvider("openai-codex", "online");
	expect(modelFreshness(registry).lastSuccessAt).not.toBeNull();
	expect(providerIds(registry, "openai-codex")).toContain("only-for-a");
	failed = true;
	fx.auth.keys.setRuntime("openai-codex", "live-b");
	await registry.refreshProvider("openai-codex", "online");
	expect(modelFreshness(registry).lastSuccessAt).toBeNull();
	expect(modelFreshness(registry).error).not.toBeNull();
	expect(providerIds(registry, "openai-codex")).not.toContain("only-for-a");
	expect(registry.find("unrelated", "preserved")).toBeDefined();
});

test("cache success metadata commits atomically with payload and survives cancelled or failed publication", async () => {
	const file = fx.dir.join("atomic.db");
	const original = testModel({ id: "old", provider: "atomic" });
	const at = Date.now() - 10000;
	writeModelCache("atomic", at, [original], true, "", file);
	const abort = new AbortController();
	abort.abort();
	expect(
		await writeModelCacheAsync(
			"atomic",
			at + 1,
			[testModel({ id: "aborted", provider: "atomic" })],
			false,
			"",
			file,
			[],
			undefined,
			abort.signal,
			at + 1,
		),
	).toBe("aborted");
	expect(readModelCache("atomic", 3600000, Date.now, file)?.successfulAt).toBe(at);
	using db = new Database(file);
	db.run(
		"CREATE TRIGGER reject_payload BEFORE INSERT ON model_cache BEGIN SELECT RAISE(ABORT,'synthetic publication failure'); END",
	);
	await resolveProviderModels(
		{
			providerId: "atomic",
			cacheProviderId: "atomic",
			cacheDbPath: file,
			staticModels: [],
			fetchDynamicModels: async () => [
				{
					id: "new",
					name: "new",
					api: "openai-completions",
					provider: "atomic",
					baseUrl: "https://atomic.invalid",
					contextWindow: 128000,
					maxTokens: 8192,
					input: ["text"],
					reasoning: false,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		},
		"online",
	);
	const unchanged = readModelCache("atomic", 3600000, Date.now, file);
	expect(unchanged?.models.map(model => model.id)).toEqual(["old"]);
	expect(unchanged?.successfulAt).toBe(at);
	db.run("DROP TRIGGER reject_payload");
	expect(
		await writeModelCacheAsync("atomic", at + 2, [original], false, "", file, [], undefined, undefined, at + 2),
	).toBe("refreshed");
	expect(readModelCache("atomic", 3600000, Date.now, file)?.successfulAt).toBe(at + 2);
});

for (const scenario of ["late-success", "late-failure", "a-b-a", "full-refresh"] as const) {
	test(`native provider epochs reject ${scenario} from a superseded identity`, async () => {
		const file = fx.dir.join("epochs.yml");
		await Bun.write(
			file,
			JSON.stringify({
				providers: { "openai-codex": { baseUrl: "https://epochs.invalid", api: "openai-codex-responses" } },
			}),
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let countA = 0;
		const registry = new ModelRegistry(fx.auth, file, {
			settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
			fetch: async (input, init) => {
				if (!String(input).startsWith("https://epochs.invalid")) return new Response("unused", { status: 503 });
				const a = new Headers(init?.headers).get("authorization") === "Bearer epoch-a";
				if (a && ++countA === 1) {
					entered.resolve();
					await release.promise;
					return scenario === "late-failure"
						? new Response("synthetic old failure", { status: 503 })
						: Response.json({ models: [{ slug: "obsolete-a", supported_in_api: true }] });
				}
				return Response.json({ models: [{ slug: a ? "current-a" : "current-b", supported_in_api: true }] });
			},
		});
		fx.auth.keys.setRuntime("openai-codex", "epoch-a");
		const old =
			scenario === "full-refresh" ? registry.refresh("online") : registry.refreshProvider("openai-codex", "online");
		await entered.promise;
		fx.auth.keys.setRuntime("openai-codex", "epoch-b");
		await registry.refreshProvider("openai-codex", "online");
		let expected = "current-b";
		if (scenario === "a-b-a") {
			fx.auth.keys.setRuntime("openai-codex", "epoch-a");
			await registry.refreshProvider("openai-codex", "online");
			expected = "current-a";
		}
		const state = registry.getProviderDiscoveryState("openai-codex");
		const freshness = modelFreshness(registry);
		expect(providerIds(registry, "openai-codex")).toContain(expected);
		release.resolve();
		await old;
		expect(providerIds(registry, "openai-codex")).toContain(expected);
		expect(providerIds(registry, "openai-codex")).not.toContain("obsolete-a");
		expect(registry.getProviderDiscoveryState("openai-codex")).toEqual(state);
		expect(modelFreshness(registry)).toEqual(freshness);
		// The cancelled pass must not overwrite the same-identity disk row in the A->B->A case either.
		const reopened = new ModelRegistry(fx.auth, file, {
			fetch: async () => {
				throw new Error("offline");
			},
		});
		await reopened.hydrateCredentialScopedModelCaches(new Set(["openai-codex"]));
		expect(providerIds(reopened, "openai-codex")).toContain(expected);
		expect(providerIds(reopened, "openai-codex")).not.toContain("obsolete-a");
	});
}

test("explicit native command-key failure reports safe authentication state while passive suppression stays silent", async () => {
	const file = fx.dir.join("failed-helper.yml");
	const mode = fx.dir.join("helper-mode");
	await Bun.write(mode, "fail");
	const helper = `!if [ "$(cat '${mode}')" = ok ]; then printf credential-fixture; else printf private-command-output; exit 1; fi`;
	await Bun.write(
		file,
		JSON.stringify({
			providers: {
				"openai-codex": { apiKey: helper, baseUrl: "https://helper-codex.invalid", api: "openai-codex-responses" },
			},
		}),
	);
	const registry = new ModelRegistry(fx.auth, file, {
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
		fetch: async () => Response.json({ models: [{ slug: "last-good-helper-model", supported_in_api: true }] }),
	});
	await registry.refresh("online");
	expect(modelFreshness(registry).error).toBeNull();
	const cold = await refreshModels(registry, true);
	expect(cold.error).not.toBeNull();
	expect(JSON.stringify(cold)).not.toContain("private-command-output");
	expect(JSON.stringify(cold)).not.toContain(helper);
	await Bun.write(mode, "ok");
	const good = await refreshModels(registry, true);
	expect(good.error).toBeNull();
	expect(providerIds(registry, "openai-codex")).toContain("last-good-helper-model");
	await Bun.write(mode, "fail");
	const failed = await refreshModels(registry, true);
	expect(failed.error).not.toBeNull();
	expect(failed.lastSuccessAt).toBe(good.lastSuccessAt);
	expect(providerIds(registry, "openai-codex")).toContain("last-good-helper-model");
	expect(JSON.stringify(failed)).not.toContain("private-command-output");
});

for (const mode of ["offline", "warm", "full-offline", "runtime-overrides-stored"] as const) {
	test(`weaker same-identity ${mode} discovery joins an active forced native refresh`, async () => {
		const file = fx.dir.join("strength.yml");
		await Bun.write(
			file,
			JSON.stringify({
				providers: { "openai-codex": { baseUrl: "https://strength.invalid", api: "openai-codex-responses" } },
			}),
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let warm = false;
		let calls = 0;
		const registry = new ModelRegistry(fx.auth, file, {
			settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
			fetch: async () => {
				calls++;
				if (warm) {
					entered.resolve();
					await release.promise;
				}
				return Response.json({ models: [{ slug: warm ? "forced-new" : "warm-old", supported_in_api: true }] });
			},
		});
		fx.auth.keys.setRuntime("openai-codex", "same-identity");
		await registry.refreshProvider("openai-codex", "online");
		warm = true;
		const force = registry.refreshProvider("openai-codex", "online", { refreshCommandCredentials: true });
		await entered.promise;
		let joined = false;
		if (mode === "runtime-overrides-stored")
			await fx.auth.credentials.set("openai-codex", {
				type: "oauth",
				accountId: "irrelevant-stored-account",
				access: "stored-token",
				refresh: "stored-refresh",
				expires: Date.now() + 3600000,
			});
		const passive = (
			mode === "offline"
				? registry.refreshProvider("openai-codex", "offline")
				: mode === "warm"
					? registry.refreshDiscoverableProviders(["openai-codex"])
					: registry.refresh("offline")
		).then(() => {
			joined = true;
		});
		await new Promise(resolve => setTimeout(resolve, 10));
		const prematurelyCompleted = joined;
		release.resolve();
		await Promise.all([force, passive]);
		expect(prematurelyCompleted).toBe(false);
		expect(providerIds(registry, "openai-codex")).toContain("forced-new");
		expect(registry.getProviderDiscoveryState("openai-codex")?.error).toBeUndefined();
		expect(calls).toBe(2);
	});
}

test("configured Ollama lease cancels a superseded slow probe before state and disk publication", async () => {
	const file = fx.dir.join("configured-epochs.yml");
	await Bun.write(
		file,
		JSON.stringify({
			providers: { ollama: { baseUrl: "http://configured-ollama.invalid", discovery: { type: "ollama" } } },
		}),
	);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	const registry = new ModelRegistry(fx.auth, file, {
		settings: Settings.isolated({ disabledProviders: ["llama.cpp", "lm-studio"] }),
		fetch: async () => {
			const call = ++calls;
			if (call === 1) {
				entered.resolve();
				await release.promise;
			}
			const name = call === 1 ? "slow-old-local" : "fast-new-local";
			return Response.json({ models: [{ name, model: name, details: { family: "llama", parameter_size: "1B" } }] });
		},
	});
	const old = registry.refreshProvider("ollama", "online");
	await entered.promise;
	const guard = setTimeout(() => release.resolve(), 100);
	await registry.refreshProvider("ollama", "online", { refreshCommandCredentials: true });
	clearTimeout(guard);
	const state = registry.getProviderDiscoveryState("ollama");
	expect(providerIds(registry, "ollama")).toContain("fast-new-local");
	release.resolve();
	await old;
	expect(registry.getProviderDiscoveryState("ollama")).toEqual(state);
	expect(providerIds(registry, "ollama")).not.toContain("slow-old-local");
	const reopened = new ModelRegistry(fx.auth, file);
	expect(providerIds(reopened, "ollama")).toContain("fast-new-local");
	expect(providerIds(reopened, "ollama")).not.toContain("slow-old-local");
});

test("attempted native OAuth renewal failure preserves cached models and reports a sanitized error", async () => {
	const account = {
		type: "oauth" as const,
		accountId: "renewal-account",
		access: "synthetic-oauth-access",
		refresh: "synthetic-oauth-refresh",
		expires: Date.now() + 3600000,
	};
	await fx.auth.credentials.set("openai-codex", account);
	const registry = new ModelRegistry(fx.auth, fx.dir.join("oauth-renewal.yml"), {
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
		fetch: async () => Response.json({ models: [{ slug: "cached-oauth-model", supported_in_api: true }] }),
	});
	await registry.refreshProvider("openai-codex", "online");
	const good = registry.getProviderDiscoveryState("openai-codex")?.fetchedAt;
	expect(providerIds(registry, "openai-codex")).toContain("cached-oauth-model");
	await fx.auth.credentials.set("openai-codex", { ...account, expires: Date.now() - 60000 });
	const failedFetch = Object.assign(async () => new Response("private renewal error", { status: 503 }), {
		preconnect: globalThis.fetch.preconnect,
	});
	const renewal = vi.spyOn(globalThis, "fetch").mockImplementation(failedFetch);
	try {
		await registry.refreshProvider("openai-codex", "online");
		expect(renewal).toHaveBeenCalled();
		expect(modelFreshness(registry).error).not.toBeNull();
		expect(providerIds(registry, "openai-codex")).toContain("cached-oauth-model");
		expect(registry.getProviderDiscoveryState("openai-codex")?.fetchedAt).toBe(good);
		expect(JSON.stringify(modelFreshness(registry))).not.toContain("private renewal error");
	} finally {
		renewal.mockRestore();
	}
});

test("an explicit refresh after a credential change supersedes the pending one instead of joining it", async () => {
	const file = fx.dir.join("rpc-identity.yml");
	await Bun.write(
		file,
		JSON.stringify({
			providers: { "openai-codex": { baseUrl: "https://identity.invalid", api: "openai-codex-responses" } },
		}),
	);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const bearers: string[] = [];
	const registry = new ModelRegistry(fx.auth, file, {
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
		fetch: async (input, init) => {
			if (!String(input).startsWith("https://identity.invalid")) return new Response("unused", { status: 503 });
			const bearer = new Headers(init?.headers).get("authorization") ?? "none";
			bearers.push(bearer);
			if (bearer === "Bearer account-a") {
				entered.resolve();
				await release.promise;
			}
			return Response.json({
				models: [{ slug: bearer === "Bearer account-a" ? "only-a" : "only-b", supported_in_api: true }],
			});
		},
	});
	fx.auth.keys.setRuntime("openai-codex", "account-a");
	const first = refreshModels(registry);
	await entered.promise;
	fx.auth.keys.setRuntime("openai-codex", "account-b");
	const second = refreshModels(registry);
	const repeated = refreshModels(registry);
	const current = await second;
	await repeated;
	expect(current).toMatchObject({ pending: false, error: null });
	expect(providerIds(registry, "openai-codex")).toContain("only-b");
	release.resolve();
	// The replaced caller reports the outcome that is actually in effect.
	expect(await first).toEqual(current);
	expect(providerIds(registry, "openai-codex")).not.toContain("only-a");
	expect(bearers).toEqual(["Bearer account-a", "Bearer account-b"]);
});

for (const overlap of ["policy-reapply", "second-force", "changed-endpoint"] as const) {
	test(`configured discovery lands across a static rebuild (${overlap})`, async () => {
		const file = fx.dir.join("rebuild.yml");
		const configure = (host: string) =>
			Bun.write(
				file,
				JSON.stringify({
					providers: {
						ollama: {
							baseUrl: `http://${host}.invalid`,
							api: "openai-completions",
							auth: "none",
							discovery: { type: "ollama" },
						},
					},
				}),
			);
		await configure("first-host");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const registry = new ModelRegistry(fx.auth, file, {
			settings: Settings.isolated({ disabledProviders: ["llama.cpp", "lm-studio"] }),
			fetch: async input => {
				const name = String(input).includes("second-host") ? "from-second-host" : "from-first-host";
				if (String(input).includes("first-host")) {
					entered.resolve();
					await release.promise;
				}
				return Response.json({
					models: [{ name, model: name, details: { family: "llama", parameter_size: "1B" } }],
				});
			},
		});
		const force = registry.refresh("online", { refreshCommandCredentials: true });
		await entered.promise;
		if (overlap === "changed-endpoint") await configure("second-host");
		const overlapping =
			overlap === "policy-reapply"
				? registry.reapplyModelPolicies()
				: registry.refresh("online", { refreshCommandCredentials: true });
		await Bun.sleep(10);
		release.resolve();
		await Promise.all([force, overlapping]);
		const expected = overlap === "changed-endpoint" ? "from-second-host" : "from-first-host";
		expect(providerIds(registry, "ollama")).toEqual([expected]);
		expect(registry.getProviderDiscoveryState("ollama")?.models).toEqual([expected]);
	});
}

test("a full refresh discovers a gateway known only by its override and replaces catalog metrics", async () => {
	const file = fx.dir.join("full-pass.yml");
	const scored = "gpt-5.7-sol";
	await Bun.write(
		file,
		JSON.stringify({
			providers: {
				static: {
					baseUrl: "https://static.invalid/v1",
					api: "openai-completions",
					apiKey: "synthetic",
					models: [{ id: scored }],
				},
				"custom-gateway": { baseUrl: "https://gateway.invalid", apiKey: "synthetic", transport: "pi-native" },
			},
		}),
	);
	let int = 10;
	const registry = new ModelRegistry(fx.auth, file, {
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
		fetch: async input => {
			const url = String(input);
			if (url.startsWith("https://gateway.invalid"))
				return Response.json({ models: [testModel({ provider: "custom-gateway", id: "gateway-only" })] });
			if (url !== "https://catalog.stencil.so/models.json.zstd") return new Response("unused", { status: 503 });
			const model = { id: scored, name: scored, tool_call: true, int, tps: 50 };
			return Response.json({ openai: { id: "openai", name: "OpenAI", models: { [scored]: model } } });
		},
	});
	await registry.refresh("online");
	expect(providerIds(registry, "custom-gateway")).toContain("gateway-only");
	expect(registry.find("static", scored)?.int).toBe(10);
	int = 20;
	await registry.refresh("online");
	expect(registry.find("static", scored)?.int).toBe(20);
});

test("a superseded caller waits for the request that replaced it", async () => {
	const f = setup();
	const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let calls = 0;
	f.registry.registerProvider(
		"gated",
		{
			baseUrl: "https://gated.invalid/v1",
			api: "openai-completions",
			apiKey: "synthetic",
			fetchDynamicModels: async () => {
				const call = calls++;
				entered[call]?.resolve();
				await gates[call]?.promise;
				const id = `call-${call}`;
				return [
					{
						id,
						name: id,
						contextWindow: 128000,
						maxTokens: 8192,
						input: ["text"] as const,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				];
			},
		},
		"ext://gated",
	);
	let settled = false;
	const passive = f.registry.refreshDiscoverableProviders(["gated"]).then(() => {
		settled = true;
	});
	await entered[0]!.promise;
	const force = f.registry.refresh("online", { refreshCommandCredentials: true });
	await entered[1]!.promise;
	gates[0]!.resolve();
	await Bun.sleep(10);
	expect(settled).toBe(false);
	gates[1]!.resolve();
	await Promise.all([passive, force]);
	expect(providerIds(f.registry, "gated")).toEqual(["call-1"]);
});

for (const when of ["same process", "restart", "restart after a credential switch"] as const) {
	test(`a failing endpoint never shows a configured provider the previous key's models (${when})`, async () => {
		const file = fx.dir.join("configured-switch.yml");
		const configure = (apiKey: string) =>
			Bun.write(
				file,
				JSON.stringify({
					providers: {
						gateway: {
							baseUrl: "https://gateway.invalid/v1",
							api: "openai-completions",
							apiKey,
							discovery: { type: "openai-models-list" },
						},
					},
				}),
			);
		await configure("key-a");
		const open = () =>
			new ModelRegistry(fx.auth, file, {
				settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
				fetch: async (_input, init) =>
					new Headers(init?.headers).get("authorization") === "Bearer key-a"
						? Response.json({ data: [{ id: "only-a" }] })
						: new Response("offline", { status: 503 }),
			});
		let registry = open();
		await registry.refresh("online");
		expect(providerIds(registry, "gateway")).toEqual(["only-a"]);
		await configure("key-b");
		if (when === "same process") await registry.refresh("online");
		else {
			registry = open();
			expect(providerIds(registry, "gateway")).toEqual([]);
			if (when === "restart after a credential switch") await registry.refresh("online");
		}
		expect(providerIds(registry, "gateway")).toEqual([]);
		// The first key keeps its last good list, even while its endpoint cannot be reached.
		await configure("key-a");
		expect(providerIds(open(), "gateway")).toEqual(["only-a"]);
	});
}

for (const provider of ["openai-codex", "gateway"] as const) {
	for (const next of ["answers", "fails"] as const) {
		test(`a key switched during a refresh lists only the new key's models (${provider}, new key ${next})`, async () => {
			const file = fx.dir.join("switch-during-refresh.yml");
			await Bun.write(
				file,
				JSON.stringify({
					providers: {
						"openai-codex": { baseUrl: "https://switch.invalid", api: "openai-codex-responses" },
						gateway: {
							baseUrl: "https://switch.invalid/v1",
							api: "openai-completions",
							discovery: { type: "openai-models-list" },
							apiKey: "unused",
						},
					},
				}),
			);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const registry = new ModelRegistry(fx.auth, file, {
				settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
				fetch: async (input, init) => {
					if (!String(input).startsWith("https://switch.invalid")) return new Response("unused", { status: 503 });
					const a = new Headers(init?.headers).get("authorization") === "Bearer key-a";
					if (a) {
						entered.resolve();
						await release.promise;
					} else if (next === "fails") return new Response("offline", { status: 503 });
					const id = a ? "only-a" : "only-b";
					return Response.json({ data: [{ id }], models: [{ slug: id, supported_in_api: true }] });
				},
			});
			fx.auth.keys.setRuntime(provider, "key-a");
			const refresh = registry.refreshProvider(provider, "online");
			await entered.promise;
			fx.auth.keys.setRuntime(provider, "key-b");
			release.resolve();
			await refresh;
			expect(providerIds(registry, provider)).not.toContain("only-a");
			if (next === "answers") expect(providerIds(registry, provider)).toContain("only-b");
			else expect(registry.getProviderDiscoveryState(provider)?.models).not.toContain("only-a");
		});
	}
}

const configureGateway = (name: string, config: Record<string, unknown>) =>
	Bun.write(
		fx.dir.join(`${name}.yml`),
		JSON.stringify({
			providers: {
				gateway: {
					baseUrl: "https://gateway.invalid/v1",
					api: "openai-completions",
					discovery: { type: "openai-models-list" },
					...config,
				},
			},
		}),
	);

/** A models.yml gateway that lists `only-<key>` for each key in `online`, and fails for the others. */
async function gateway(name: string, online: Set<string>, config: Record<string, unknown> = { apiKey: "unused" }) {
	const file = fx.dir.join(`${name}.yml`);
	await configureGateway(name, config);
	return (auth = fx.auth, before?: (key: string) => Promise<void>) =>
		new ModelRegistry(auth, file, {
			settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
			fetch: async (_input, init) => {
				const key = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer key-", "");
				await before?.(key);
				return online.has(key)
					? Response.json({ data: [{ id: `only-${key}` }] })
					: new Response("offline", { status: 503 });
			},
		});
}

test("a failed refresh does not replace the list another key saved meanwhile", async () => {
	const online = new Set(["a", "b"]);
	const open = await gateway("overlap", online);
	fx.auth.keys.setRuntime("gateway", "key-a");
	await open().refreshProvider("gateway", "online");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const slow = open(fx.auth, async () => {
		entered.resolve();
		await release.promise;
	});
	online.delete("a");
	const late = slow.refreshProvider("gateway", "online");
	await entered.promise;
	const otherAuth = createInMemoryAuthStorage();
	otherAuth.keys.setRuntime("gateway", "key-b");
	await open(otherAuth).refreshProvider("gateway", "online");
	release.resolve();
	await late;
	online.clear();
	expect(providerIds(open(otherAuth), "gateway")).toEqual(["only-b"]);
	expect(providerIds(open(), "gateway")).toEqual([]);
	otherAuth.close();
});

test("signing out and back in to another key does not bring the first key's list back", async () => {
	const online = new Set(["a"]);
	const registry = (await gateway("sign-out", online))();
	const signIn = async (key: string) => {
		fx.auth.keys.setRuntime("gateway", key);
		await registry.refreshProvider("gateway", "online");
		return providerIds(registry, "gateway");
	};
	expect(await signIn("key-a")).toEqual(["only-a"]);
	expect(await signIn("key-b")).toEqual([]);
	// Signed out, the last saved list stays visible.
	expect(await signIn("")).toEqual(["only-a"]);
	expect(await signIn("key-b")).toEqual([]);
});

test("opening a picker after a key switch lists the new key's models before the list expires", async () => {
	const registry = (await gateway("picker", new Set(["a", "b"])))();
	fx.auth.keys.setRuntime("gateway", "key-a");
	await registry.refresh("online");
	expect(await registry.refreshIfStale()).toBe(false);
	fx.auth.keys.setRuntime("gateway", "key-b");
	expect(await registry.refreshIfStale()).toBe(true);
	expect(providerIds(registry, "gateway")).toEqual(["only-b"]);
	expect(await registry.refreshIfStale()).toBe(false);
});

test("opening a picker after a switch to a key whose endpoint fails asks the provider once", async () => {
	const asked: string[] = [];
	const registry = (await gateway("picker-fails", new Set(["a"])))(fx.auth, async key => {
		asked.push(key);
	});
	fx.auth.keys.setRuntime("gateway", "key-a");
	await registry.refresh("online");
	asked.length = 0;
	fx.auth.keys.setRuntime("gateway", "key-b");
	expect(await registry.refreshIfStale()).toBe(true);
	expect(asked).toEqual(["b"]);
	expect(providerIds(registry, "gateway")).toEqual([]);
});

test("an expired list after a switch to a key whose endpoint fails is refreshed once", async () => {
	const file = fx.dir.join("picker-expired.yml");
	await configureGateway("picker-expired", { apiKey: "unused" });
	const lists: string[] = [];
	const registry = new ModelRegistry(fx.auth, file, {
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
		fetch: async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const key = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer key-", "");
			if (url.hostname === "gateway.invalid" && url.pathname === "/v1/models") lists.push(key);
			return key === "a" ? Response.json({ data: [{ id: "only-a" }] }) : new Response("offline", { status: 503 });
		},
	});
	fx.auth.keys.setRuntime("gateway", "key-a");
	await registry.refresh("online");
	lists.length = 0;
	fx.auth.keys.setRuntime("gateway", "key-b");
	const now = Date.now.bind(Date);
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 24 * 60 * 60 * 1000);
	try {
		expect(await registry.refreshIfStale()).toBe(true);
	} finally {
		clock.mockRestore();
	}
	// The whole refresh asks for the list, finds out what the failing gateway is and asks again.
	// A fetch of the switched provider ahead of it would be a third request.
	expect(lists).toEqual(["b", "b"]);
	expect(providerIds(registry, "gateway")).toEqual([]);
});

test("a list that landed early leaves when its key is replaced before the refresh ends", async () => {
	const file = fx.dir.join("early.yml");
	const provider = (host: string, apiKey?: string) => ({
		baseUrl: `https://${host}.invalid/v1`,
		api: "openai-completions",
		discovery: { type: "openai-models-list" },
		...(apiKey ? { apiKey } : {}),
	});
	await Bun.write(
		file,
		JSON.stringify({
			providers: {
				gateway: provider("gateway"),
				second: provider("second", "key-s"),
				third: provider("third", "key-t"),
			},
		}),
	);
	const gates: Record<string, PromiseWithResolvers<void>> = {
		second: Promise.withResolvers<void>(),
		third: Promise.withResolvers<void>(),
	};
	const registry = new ModelRegistry(fx.auth, file, {
		settings: Settings.isolated({ disabledProviders: ["ollama", "llama.cpp", "lm-studio"] }),
		fetch: async (input, init) => {
			const host = new URL(input instanceof Request ? input.url : String(input)).hostname.split(".")[0]!;
			if (!["gateway", "second", "third"].includes(host)) return new Response("offline", { status: 503 });
			await gates[host]?.promise;
			const key = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer key-", "");
			return Response.json({ data: [{ id: `only-${key}` }] });
		},
	});
	const listed = async (name: string) => {
		for (let waited = 0; waited < 3000 && providerIds(registry, name).length === 0; waited += 20) await Bun.sleep(20);
		return providerIds(registry, name);
	};
	fx.auth.keys.setRuntime("gateway", "key-a");
	const pass = registry.refresh("online");
	expect(await listed("gateway")).toEqual(["only-a"]);
	fx.auth.keys.setRuntime("gateway", "key-b");
	gates.second!.resolve();
	expect(await listed("second")).toEqual(["only-s"]);
	// The third provider still holds the refresh open.
	expect(providerIds(registry, "gateway")).toEqual([]);
	gates.third!.resolve();
	await pass;
	expect(providerIds(registry, "gateway")).toEqual(["only-b"]);
});

test("opening a picker follows each provider's own last refresh, not the last full one", async () => {
	const registry = (await gateway("per-provider", new Set(["a", "b"])))();
	fx.auth.keys.setRuntime("gateway", "key-a");
	await registry.refresh("online");
	fx.auth.keys.setRuntime("gateway", "key-b");
	await registry.refreshProvider("gateway", "online");
	fx.auth.keys.setRuntime("gateway", "key-a");
	expect(await registry.refreshIfStale()).toBe(true);
	expect(providerIds(registry, "gateway")).toEqual(["only-a"]);
});

test("opening a picker once after editing the key in models.yml lists the new key's models", async () => {
	const registry = (await gateway("edited", new Set(["a", "b"]), { apiKey: "key-a" }))();
	await registry.refresh("online");
	expect(providerIds(registry, "gateway")).toEqual(["only-a"]);
	await configureGateway("edited", { apiKey: "key-b" });
	expect(await registry.refreshIfStale()).toBe(true);
	expect(providerIds(registry, "gateway")).toEqual(["only-b"]);
});

test("signing out never merges the shown list with one another session saved", async () => {
	const online = new Set(["a", "b"]);
	const open = await gateway("merge", online);
	fx.auth.keys.setRuntime("gateway", "key-a");
	await open().refreshProvider("gateway", "online");
	// This session shows the saved list.
	const registry = open();
	expect(providerIds(registry, "gateway")).toEqual(["only-a"]);
	const otherAuth = createInMemoryAuthStorage();
	otherAuth.keys.setRuntime("gateway", "key-b");
	await open(otherAuth).refreshProvider("gateway", "online");
	otherAuth.close();
	online.clear();
	fx.auth.keys.setRuntime("gateway", "");
	await registry.refreshDiscoverableProviders(["gateway"], "online");
	expect(providerIds(registry, "gateway")).toEqual(["only-b"]);
	fx.auth.keys.setRuntime("gateway", "key-b");
	await registry.refreshDiscoverableProviders(["gateway"], "online");
	expect(providerIds(registry, "gateway")).toEqual(["only-b"]);
});

test("a gateway that needs no key still keeps the lists of the keys it is given apart", async () => {
	const online = new Set(["a"]);
	const open = await gateway("optional-key", online, { auth: "none" });
	const signIn = (key: string) =>
		fx.auth.credentials.set("gateway", { type: "api_key", key: `key-${key}`, source: "login" });
	await signIn("a");
	const registry = open();
	await registry.refreshProvider("gateway", "online");
	expect(providerIds(registry, "gateway")).toEqual(["only-a"]);
	await signIn("b");
	await registry.refreshProvider("gateway", "online");
	expect(providerIds(registry, "gateway")).toEqual([]);
	expect(providerIds(open(), "gateway")).toEqual([]);
});

test("a stored key that names an environment variable follows the variable's value", async () => {
	const variable = "SCIENT_TEST_GATEWAY_KEY";
	const online = new Set(["a"]);
	const open = await gateway("env-key", online, {});
	await fx.auth.credentials.set("gateway", { type: "api_key", key: variable, source: "login" });
	try {
		process.env[variable] = "key-a";
		const registry = open();
		await registry.refreshProvider("gateway", "online");
		expect(providerIds(registry, "gateway")).toEqual(["only-a"]);
		process.env[variable] = "key-b";
		await registry.refreshProvider("gateway", "online");
		expect(providerIds(registry, "gateway")).toEqual([]);
		expect(providerIds(open(), "gateway")).toEqual([]);
	} finally {
		delete process.env[variable];
	}
});

test("a key another session saves is seen during discovery and when a picker opens", async () => {
	const online = new Set(["a", "b", "c"]);
	const open = await gateway("other-session", online, {});
	const store = fx.dir.join("auth.db");
	const [here, elsewhere] = [await AuthStorage.create(store), await AuthStorage.create(store)];
	const signInElsewhere = (key: string) =>
		elsewhere.credentials.set("gateway", { type: "api_key", key: `key-${key}`, source: "login" });
	try {
		await signInElsewhere("a");
		await here.credentials.poll();
		const requested: string[] = [];
		const registry = open(here, async key => {
			// Built-in providers ask without a key, and the gateway's first contact also probes its kind.
			if (key === "" || requested.includes(key)) return;
			requested.push(key);
			if (key === "a") await signInElsewhere("b");
		});
		await registry.refresh("online");
		expect(requested).toEqual(["a", "b"]);
		expect(providerIds(registry, "gateway")).toEqual(["only-b"]);
		await signInElsewhere("c");
		expect(await registry.refreshIfStale()).toBe(true);
		expect(providerIds(registry, "gateway")).toEqual(["only-c"]);
		expect(await registry.refreshIfStale()).toBe(false);
	} finally {
		here.close();
		elsewhere.close();
	}
});

test("a registry that stays offline drops the previous key's saved list without a request", async () => {
	const open = await gateway("offline", new Set(["a", "b"]));
	fx.auth.keys.setRuntime("gateway", "key-a");
	await open().refreshProvider("gateway", "online");
	const requested: string[] = [];
	const registry = open(fx.auth, async key => {
		requested.push(key);
	});
	await registry.refresh("offline");
	expect(providerIds(registry, "gateway")).toEqual(["only-a"]);
	expect(await registry.refreshIfStale()).toBe(false);
	fx.auth.keys.setRuntime("gateway", "key-b");
	expect(await registry.refreshIfStale()).toBe(true);
	expect(providerIds(registry, "gateway")).toEqual([]);
	expect(await registry.refreshIfStale()).toBe(false);
	expect(requested).toEqual([]);
});

test("a key switched while its provider is disabled is discovered once the provider is enabled again", async () => {
	const file = fx.dir.join("disabled.yml");
	await configureGateway("disabled", { apiKey: "unused" });
	const local = ["ollama", "llama.cpp", "lm-studio"];
	const settings = Settings.isolated();
	cfgDisabledProviders.set(settings, local);
	const registry = new ModelRegistry(fx.auth, file, {
		settings,
		fetch: async (_input, init) =>
			Response.json({
				data: [
					{ id: `only-${(new Headers(init?.headers).get("authorization") ?? "").replace("Bearer key-", "")}` },
				],
			}),
	});
	fx.auth.keys.setRuntime("gateway", "key-a");
	await registry.refresh("online");
	cfgDisabledProviders.set(settings, [...local, "gateway"]);
	fx.auth.keys.setRuntime("gateway", "key-b");
	expect(await registry.refreshIfStale()).toBe(false);
	cfgDisabledProviders.set(settings, local);
	expect(await registry.refreshIfStale()).toBe(true);
	expect(providerIds(registry, "gateway")).toEqual(["only-b"]);
});
