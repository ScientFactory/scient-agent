import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as mcpClient from "@oh-my-pi/pi-coding-agent/mcp/client";
import { readDisabledServers } from "@oh-my-pi/pi-coding-agent/mcp/config-writer";
import { lookupMcpOAuthCredential } from "@oh-my-pi/pi-coding-agent/mcp/oauth-credentials";
import * as oauthFlow from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import { reauthorizeMcpServer } from "@oh-my-pi/pi-coding-agent/mcp/oauth-reauth";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { getAgentDir, getMCPConfigPath, getProjectDir, setAgentDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createInteractiveModeContext, createMcpManagerStub } from "../helpers/interactive-mode-context";
import { restoreEnvValue } from "../helpers/settings-test-state";

const SERVER_URL = "https://mcp.example.test/v1/mcp";
const NAME = "tools@market:api";

const pluginHttpConfig = (extra: Partial<MCPServerConfig> = {}): MCPServerConfig =>
	({
		type: "http",
		url: SERVER_URL,
		headerPolicy: "origin-locked",
		...extra,
	}) as MCPServerConfig;

beforeAll(() => initTheme());

describe("Codex plugin MCP servers on upstream URL-keyed OAuth", () => {
	let temp: TempDir;
	let authStorage: AuthStorage;
	let savedProfile: string | undefined;
	let previousProject: string;
	let previousAgent: string;

	beforeEach(() => {
		savedProfile = process.env.SCIENT_AGENT_PROFILE;
		previousProject = getProjectDir();
		previousAgent = getAgentDir();
		temp = TempDir.createSync("@scient-codex-oauth-");
		restoreEnvValue("SCIENT_AGENT_PROFILE", undefined);
		setProjectDir(temp.path());
		setAgentDir(temp.join("agent"));
		authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		setProjectDir(previousProject);
		setAgentDir(previousAgent);
		restoreEnvValue("SCIENT_AGENT_PROFILE", savedProfile);
		temp.removeSync();
	});

	it("stores URL-keyed credentials and never writes a discovered plugin server with oauth_resource into user mcp.json", async () => {
		const userMcpPath = getMCPConfigPath("user", temp.path());
		vi.spyOn(mcpClient, "connectToServer").mockImplementation((async () => {
			throw new Error(
				'HTTP 401: {"authorization_url":"https://auth.example.test/authorize","token_url":"https://auth.example.test/token","scopes":"discovered:scope"}',
			);
		}) as never);
		const observed: { clientId?: string; clientSecret?: string; scopes?: string; resource?: string }[] = [];
		vi.spyOn(oauthFlow.MCPOAuthFlow.prototype, "login").mockImplementation(async function (this: {
			config: { clientId?: string; clientSecret?: string; scopes?: string; resource?: string };
		}) {
			observed.push({
				clientId: this.config.clientId,
				clientSecret: this.config.clientSecret,
				scopes: this.config.scopes,
				resource: this.config.resource,
			});
			return { access: "access-token", refresh: "refresh-token", expires: Date.now() + 3_600_000 };
		});

		const config = pluginHttpConfig({
			auth: { type: "oauth", resource: "https://resource.example.test/api" },
			oauth: {
				clientId: "plugin-client",
				clientSecret: "plugin-secret",
				scope: "read write",
				redirectUri: "http://127.0.0.1:4321/cb",
				callbackPort: 4321,
			},
		});

		const outcome = await reauthorizeMcpServer(
			NAME,
			{ filePath: userMcpPath, scope: "user", config, discovered: true },
			{ authStorage, silent: true },
		);

		const urlKey = oauthFlow.mcpOAuthCredentialId(SERVER_URL);
		expect(outcome.persisted).toBe(false);
		expect(outcome.credentialId).toBe(urlKey);
		expect(observed).toEqual([
			{
				clientId: "plugin-client",
				clientSecret: "plugin-secret",
				scopes: "read write",
				resource: "https://resource.example.test/api",
			},
		]);
		expect(await Bun.file(userMcpPath).exists()).toBe(false);
		expect(lookupMcpOAuthCredential(authStorage, config)?.credentialId).toBe(urlKey);
	});

	it("clears URL-keyed auth on /mcp unauth without writing discovered plugin servers into user mcp.json", async () => {
		const userMcpPath = getMCPConfigPath("user", temp.path());
		const urlKey = oauthFlow.mcpOAuthCredentialId(SERVER_URL);
		await authStorage.credentials.set(urlKey, {
			type: "oauth",
			access: "tok",
			refresh: "ref",
			expires: Date.now() + 3_600_000,
		});

		const config = pluginHttpConfig({ auth: { type: "oauth", resource: "https://resource.example.test/api" } });
		const ctx = createInteractiveModeContext({
			session: { modelRegistry: { authStorage } },
			mcpManager: createMcpManagerStub({
				getServerConfig: vi.fn(() => config),
				getSource: vi.fn(() => ({
					provider: "codex-plugins",
					providerName: "Codex Plugins",
					path: "/codex/plugin/.mcp.json",
					level: "user" as const,
				})),
			}),
		});

		await new MCPCommandController(ctx).handle(`/mcp unauth ${NAME}`);
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(authStorage.credentials.get(urlKey)).toBeUndefined();
		expect(await Bun.file(userMcpPath).exists()).toBe(false);
	});

	it("toggles an imported plugin server through disabledServers without writing into user mcp.json", async () => {
		const userMcpPath = getMCPConfigPath("user", temp.path());
		const ctx = createInteractiveModeContext({
			session: { modelRegistry: { authStorage } },
			mcpManager: createMcpManagerStub({
				getServerConfig: vi.fn(() => pluginHttpConfig()),
				getSource: vi.fn(() => ({
					provider: "codex-plugins",
					providerName: "Codex Plugins",
					path: "/codex/plugin/.mcp.json",
					level: "user" as const,
				})),
			}),
		});

		await new MCPCommandController(ctx).handle(`/mcp disable ${NAME}`);
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(await readDisabledServers(userMcpPath)).toEqual([NAME]);
		const written = (await Bun.file(userMcpPath).json()) as { mcpServers?: Record<string, unknown> };
		expect(written.mcpServers?.[NAME]).toBeUndefined();
	});

	it("lets an explicit Authorization header (bearer_token_env_var) suppress URL-keyed OAuth", async () => {
		const urlKey = oauthFlow.mcpOAuthCredentialId(SERVER_URL);
		await authStorage.credentials.set(urlKey, {
			type: "oauth",
			access: "oauth-token",
			refresh: "ref",
			expires: Date.now() + 3_600_000,
		});
		const bearerServer = pluginHttpConfig({ headers: { Authorization: "Bearer static-pat" } });
		expect(lookupMcpOAuthCredential(authStorage, bearerServer)).toBeUndefined();
	});
});

describe("one-time migration of legacy server-bound MCP OAuth rows", () => {
	let temp: TempDir;

	beforeEach(() => {
		temp = TempDir.createSync("@scient-mcp-oauth-migrate-");
	});

	afterEach(() => {
		temp.removeSync();
	});

	it("migrates bound rows to URL keys once on open, prefers latest expiry, never overwrites existing URL keys, and deletes migrated rows", async () => {
		const dbPath = path.join(temp.path(), "agent.db");
		const urlA = "https://alpha.example.test/mcp";
		const urlB = "https://beta.example.test/mcp";
		const targetA = `mcp_oauth:profile:default:${urlA}`;
		const targetB = `mcp_oauth:profile:work:${urlB}`;
		const boundA1 = `mcp_oauth:server:default:${encodeURIComponent("p1@m:api")}:${urlA}`;
		const boundA2 = `mcp_oauth:server:default:${encodeURIComponent("p2@m:api")}:${urlA}`;
		const boundB = `mcp_oauth:server:work:${encodeURIComponent("p1@m:beta")}:${urlB}`;

		// Seed a raw SQLite store directly (bypassing open()) to simulate a pre-A2 database.
		await fs.mkdir(path.dirname(dbPath), { recursive: true });
		const seedStore = new SqliteAuthCredentialStore(new Database(dbPath));
		await seedStore.replaceAuthCredentials(boundA1, [
			{
				type: "oauth",
				access: "older-token",
				refresh: "r1",
				expires: 1_000,
				clientId: "cid-1",
			} as oauthFlow.MCPStoredOAuthCredential,
		]);
		await seedStore.replaceAuthCredentials(boundA2, [
			// Legacy bound rows never stored clientSecret; migration preserves the current token until re-login.
			{
				type: "oauth",
				access: "newer-token",
				refresh: "r2",
				expires: 9_000,
				clientId: "cid-2",
			} as oauthFlow.MCPStoredOAuthCredential,
		]);
		await seedStore.replaceAuthCredentials(targetB, [
			{ type: "oauth", access: "existing-url-token", refresh: "r-keep", expires: 2_000 },
		]);
		await seedStore.replaceAuthCredentials(boundB, [
			{ type: "oauth", access: "should-not-overwrite", refresh: "r-drop", expires: 99_000 },
		]);
		seedStore.close();

		// First open migrates boundA1/boundA2 -> targetA (latest expiry wins), keeps targetB, and removes all bound rows.
		const opened = await AuthStorage.create(dbPath);
		await opened.credentials.reload();
		try {
			expect(opened.credentials.get(targetA)).toMatchObject({
				type: "oauth",
				access: "newer-token",
				refresh: "r2",
				expires: 9_000,
				clientId: "cid-2",
			});
			expect(opened.credentials.get(targetB)).toMatchObject({
				type: "oauth",
				access: "existing-url-token",
			});
			expect(opened.credentials.get(boundA1)).toBeUndefined();
			expect(opened.credentials.get(boundA2)).toBeUndefined();
			expect(opened.credentials.get(boundB)).toBeUndefined();
		} finally {
			opened.close();
		}

		// Re-opening is idempotent and leaves migrated credentials untouched.
		const reopened = await AuthStorage.create(dbPath);
		await reopened.credentials.reload();
		try {
			expect(reopened.credentials.get(targetA)).toMatchObject({ access: "newer-token" });
			expect(reopened.credentials.get(targetB)).toMatchObject({ access: "existing-url-token" });
		} finally {
			reopened.close();
		}
	});
});
