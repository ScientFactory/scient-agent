import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getOAuthProviders, isLoginListed } from "@oh-my-pi/pi-ai/oauth";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import type { ModelRegistry } from "../../src/config/model-registry";
import {
	addSignInDetails,
	BROKER_SIGN_OUT_REFUSAL,
	type RpcLoginProvider,
	removeStoredSignIn,
	signInStoreId,
	signOutOverRpc,
} from "../../src/scient/sign-in-providers";

const ENV = ["OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];

/** The list `get_login_providers` sends: Oh My Pi's entries, with Scient's details added. */
function listSignInProviders(auth: AuthStorage): RpcLoginProvider[] {
	const providers = getOAuthProviders()
		.filter(provider => isLoginListed(provider, auth.credentials))
		.map(provider => ({
			id: provider.id,
			name: provider.name,
			available: provider.available,
			authenticated: auth.keys.source(provider.storeCredentialsAs ?? provider.id) !== undefined,
		}));
	addSignInDetails(providers, auth);
	return providers as RpcLoginProvider[];
}

describe("sign-in providers", () => {
	let dir: string;
	let auth: AuthStorage;
	const saved = new Map<string, string | undefined>();

	beforeEach(async () => {
		for (const name of ENV) {
			saved.set(name, process.env[name]);
			delete process.env[name];
		}
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "scient-sign-in-providers-"));
		auth = await AuthStorage.create(path.join(dir, "agent.db"));
	});

	afterEach(() => {
		auth.close();
		fs.rmSync(dir, { recursive: true, force: true });
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	const entry = (id: string) => listSignInProviders(auth).find(provider => provider.id === id);

	it("tells an account sign-in from a pasted key", () => {
		expect(entry("openai-codex")?.kind).toBe("account");
		expect(entry("openai-codex-device")?.kind).toBe("account");
		expect(entry("deepseek")?.kind).toBe("key");
	});

	// Every sign-in an upstream rule implements as a custom hook, by what it asks for.
	const KEY_SIGN_INS = [
		"xiaomi",
		"cloudflare-ai-gateway",
		"cloudflare-workers-ai",
		"alibaba-coding-plan",
		"alibaba-token-plan",
		"otari",
	];
	const ACCOUNT_SIGN_INS = [
		"github-copilot",
		"cursor",
		"perplexity",
		"kilo",
		"openai-codex-device",
		"snowflake",
		// A browser sign-in, or adopting the Devin CLI's stored sign-in: nothing to paste.
		"mistral-vibe-sign-in",
		"devin-cli",
		"devin-windsurf",
		// A Google browser sign-in through the managed Antigravity CLI.
		"antigravity-cli",
		// A Google browser sign-in for a Google AI Ultra plan.
		"google-ai-ultra",
		// AWS Identity Center, Builder ID, or Google and GitHub through a one-time code; a key is one choice among them.
		"kiro-login",
	];
	/** Hooks named differently from the entry that uses them. */
	const HOOK_ENTRY: Record<string, string> = { "mistral-vibe-sign-in": "mistral", "kiro-login": "kiro" };

	it("goes by what a hook-implemented sign-in asks for, not by how it is implemented", () => {
		// These hooks prompt for a pasted key or token.
		for (const id of KEY_SIGN_INS) expect(entry(id)?.kind, id).toBe("key");
		// These run a browser, device or one-time-code flow.
		for (const id of ACCOUNT_SIGN_INS) expect(entry(HOOK_ENTRY[id] ?? id)?.kind, id).toBe("account");
	});

	it("classifies every custom sign-in upstream defines", () => {
		// A new upstream hook would otherwise be reported as an account sign-in by default.
		const hooks = authProviders().flatMap(({ login }) => (login?.kind === "custom" ? [login.hook] : []));
		expect(hooks.length).toBeGreaterThan(0);
		expect(hooks.filter(hook => !KEY_SIGN_INS.includes(hook) && !ACCOUNT_SIGN_INS.includes(hook))).toEqual([]);
	});

	it("exposes only OAuth email identities to hosts, never stored secrets", async () => {
		await auth.credentials.set("openai-codex", {
			type: "oauth",
			access: "synthetic-access",
			refresh: "synthetic-refresh",
			expires: Date.now() + 60000,
			email: " Ada@Scient.Test ",
		});
		expect(entry("openai-codex")?.emails).toEqual(["ada@scient.test"]);
		expect(entry("openai-codex-device")?.emails).toEqual(["ada@scient.test"]);
		const json = JSON.stringify(listSignInProviders(auth));
		expect(json).not.toContain("synthetic-access");
		expect(json).not.toContain("synthetic-refresh");
		expect(entry("deepseek")?.emails).toBeUndefined();
	});

	it("reports nothing as signed in on a new store", () => {
		for (const id of ["openai-codex", "deepseek"]) {
			expect(entry(id)).toMatchObject({ authenticated: false, stored: false });
		}
	});

	it("reports a stored sign-in on every entry that shares its store", async () => {
		expect(signInStoreId("openai-codex-device")).toBe("openai-codex");
		await auth.credentials.set("openai-codex", {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		});
		// One account, two ways to sign in: a host shows it once by `store`.
		expect(entry("openai-codex")).toMatchObject({ authenticated: true, stored: true, store: "openai-codex" });
		expect(entry("openai-codex-device")).toMatchObject({
			authenticated: true,
			stored: true,
			store: "openai-codex",
		});
		expect(entry("deepseek")).toMatchObject({ authenticated: false, stored: false });
	});

	it("tells a key from the environment from a stored one", () => {
		process.env.DEEPSEEK_API_KEY = "sk-from-the-environment";
		expect(entry("deepseek")).toMatchObject({ authenticated: true, stored: false });
	});

	it("removes a stored sign-in through either entry that shares its store", async () => {
		await auth.credentials.set("openai-codex", { type: "api_key", key: "sk-test" });
		expect(await removeStoredSignIn(auth, "openai-codex-device")).toBe(true);
		expect(entry("openai-codex")).toMatchObject({ authenticated: false, stored: false });
	});

	it("removes a sign-in another process stored after this one started", async () => {
		const otherProcess = await AuthStorage.create(path.join(dir, "agent.db"));
		try {
			await otherProcess.credentials.set("deepseek", { type: "api_key", key: "sk-test" });
			expect(await removeStoredSignIn(auth, "deepseek")).toBe(true);
			await otherProcess.credentials.reload();
			expect(otherProcess.credentials.has("deepseek")).toBe(false);
		} finally {
			otherProcess.close();
		}
	});

	it("asks the store itself, not its local copy, before and after the removal", async () => {
		await auth.credentials.set("deepseek", { type: "api_key", key: "sk-test" });
		const steps: string[] = [];
		const watched = {
			credentials: {
				heldByBrokerFor: (provider: string) => auth.credentials.heldByBrokerFor(provider),
				revalidate: async () => {
					steps.push("revalidate");
					await auth.credentials.revalidate();
				},
				remove: async (provider: string) => {
					steps.push("remove");
					await auth.credentials.remove(provider);
				},
				has: (provider: string) => auth.credentials.has(provider),
			},
		} as unknown as Pick<AuthStorage, "credentials">;
		expect(await removeStoredSignIn(watched, "deepseek")).toBe(true);
		expect(steps).toEqual(["revalidate", "remove", "revalidate"]);
	});

	it("fails when the store still holds the sign-in after the removal", async () => {
		await auth.credentials.set("deepseek", { type: "api_key", key: "sk-test" });
		// A store whose delete does not land, as when its database is locked: the
		// in-memory copy goes, and the next read of the store brings it back.
		const stuck = {
			credentials: {
				heldByBrokerFor: (provider: string) => auth.credentials.heldByBrokerFor(provider),
				revalidate: () => auth.credentials.revalidate(),
				remove: async () => {},
				has: (provider: string) => auth.credentials.has(provider),
			},
		} as unknown as Pick<AuthStorage, "credentials">;
		await expect(removeStoredSignIn(stuck, "deepseek")).rejects.toThrow(/could not be removed/);
		expect(entry("deepseek")).toMatchObject({ stored: true });
	});

	it("refuses to sign out when an auth broker holds the sign-ins, and lists them as not removable", async () => {
		await auth.credentials.set("deepseek", { type: "api_key", key: "sk-test" });
		// The same store, seen as a broker's snapshot.
		const credentials = new Proxy(auth.credentials, {
			get: (target, key) => {
				if (key === "heldByBrokerFor") return (provider: string) => provider === "deepseek";
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const brokerHeld = { keys: auth.keys, credentials } as unknown as AuthStorage;
		expect(auth.credentials.heldByBroker).toBe(false);

		expect(listSignInProviders(brokerHeld).find(provider => provider.id === "deepseek")).toMatchObject({
			authenticated: true,
			stored: false,
		});
		await expect(removeStoredSignIn(brokerHeld, "deepseek")).rejects.toThrow(BROKER_SIGN_OUT_REFUSAL);
		expect(entry("deepseek")).toMatchObject({ authenticated: true, stored: true });
	});

	it("does nothing for an entry it does not know", async () => {
		expect(signInStoreId("no-such-provider")).toBeUndefined();
		expect(await removeStoredSignIn(auth, "no-such-provider")).toBe(false);
	});

	describe("logout over RPC", () => {
		let reapplied: number;
		const registryFor = (authStorage: AuthStorage) =>
			({
				authStorage,
				reapplySignInProjections: () => {
					reapplied += 1;
				},
			}) as unknown as ModelRegistry;

		beforeEach(() => {
			reapplied = 0;
		});

		it("signs out every stored sign-in of an entry when the host names no credential", async () => {
			await auth.credentials.set("openai-codex", { type: "api_key", key: "sk-test" });
			expect(await signOutOverRpc(registryFor(auth), "openai-codex-device")).toEqual({
				data: { providerId: "openai-codex-device" },
			});
			expect(entry("openai-codex")).toMatchObject({ stored: false });
			expect(reapplied).toBe(1);
		});

		it("answers with an error for a bad request, an unknown entry or a broker's sign-ins", async () => {
			expect(await signOutOverRpc(registryFor(auth), 42)).toEqual({
				error: "providerId must be a string",
			});
			expect(await signOutOverRpc(registryFor(auth), "no-such-provider")).toEqual({
				error: "Unknown sign-in provider: no-such-provider",
			});
			const credentials = new Proxy(auth.credentials, {
				get: (target, key) => {
					if (key === "heldByBrokerFor") return (provider: string) => provider === "deepseek";
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const brokerHeld = { keys: auth.keys, credentials } as unknown as AuthStorage;
			expect(await signOutOverRpc(registryFor(brokerHeld), "deepseek")).toEqual({
				error: BROKER_SIGN_OUT_REFUSAL,
			});
			expect(reapplied).toBe(0);
		});
	});
});
