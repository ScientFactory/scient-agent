import { expect, test, vi } from "bun:test";
import { withoutCommandCredentials } from "../../src/scient/discovery-credentials";
import { resolveConfigValue, invalidateCommandConfig } from "../../src/config/resolve-config-value";
import { Settings } from "../../src/config/settings";
import { ModelRegistry } from "../../src/config/model-registry";
import { modelFreshness, refreshModels } from "../../src/scient/model-freshness";
import { providerIds, useRegistryFixture } from "../helpers/t-model-3";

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
