import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { initializeWithSettings, loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import { clearCache as clearFsCache, readFile as readCachedFile } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { MCPServer } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import type { Skill } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { cfgEnabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as dotenvPin from "@oh-my-pi/pi-utils/dotenv-pin";
import { restoreEnvValue } from "../helpers/settings-test-state";
import "@oh-my-pi/pi-coding-agent/discovery";

const ENV_KEYS = [
	"SCIENT_AGENT_ENABLE_SOURCES",
	"SCIENT_AGENT_CODEX_REMOTE_PLUGINS",
	"CODEX_HOME",
	"CODEX_PLUGIN_TEST_TOKEN",
	"CODEX_PLUGIN_TEST_PAT",
];

async function writeSkill(root: string, relDir: string, name: string): Promise<string> {
	const skillPath = path.join(root, relDir, "SKILL.md");
	await Bun.write(skillPath, `---\nname: ${name}\ndescription: ${name} skill\n---\nUse ${name}.\n`);
	return skillPath;
}

describe("installed Codex plugins", () => {
	let temp: TempDir;
	let settings: Settings;
	let release: () => void;
	let saved: Record<string, string | undefined>;
	let cwd: string;
	let codexHome: string;
	let researchRoot: string;
	let researchSkill: string;

	const skills = async () =>
		(await loadCapability<Skill>("skills", { cwd })).items.filter(item => item._source.provider === "codex-plugins");
	const loadMcp = async () => {
		const result = await loadCapability<MCPServer>("mcps", { cwd });
		const items = result.items.filter(item => item._source.provider === "codex-plugins");
		return { items, byName: new Map(items.map(s => [s.name, s])), warnings: result.warnings };
	};

	async function installPlugin(
		id: string,
		files: Record<string, string | Record<string, unknown>>,
		configLines: string[] = ["enabled = true"],
		version = "1.0.0",
	): Promise<string> {
		const [name, marketplace] = id.split("@");
		const root = path.join(codexHome, "plugins", "cache", marketplace, name, version);
		for (const [rel, body] of Object.entries(files)) {
			const text = typeof body === "string" ? body : JSON.stringify(body);
			await Bun.write(path.join(root, rel), text);
		}
		const configPath = path.join(codexHome, "config.toml");
		const existing = await Bun.file(configPath)
			.text()
			.catch(() => "");
		await Bun.write(configPath, `${existing}\n[plugins."${id}"]\n${configLines.join("\n")}\n`);
		clearFsCache();
		return root;
	}

	beforeEach(async () => {
		saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		for (const key of ENV_KEYS) restoreEnvValue(key, undefined);
		settings = Settings.isolated();
		release = initializeWithSettings(settings);
		temp = TempDir.createSync("@scient-codex-plugins-");
		const home = temp.join("home");
		codexHome = temp.join("codex-home");
		cwd = temp.join("project");
		await fs.mkdir(cwd, { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(home);
		restoreEnvValue("CODEX_HOME", codexHome);
		restoreEnvValue("CODEX_PLUGIN_TEST_TOKEN", "forwarded-value");
		restoreEnvValue("CODEX_PLUGIN_TEST_PAT", "pat-value");

		// Install two versions (0.9.0 and 1.2.0) plus a `latest` symlink to 0.9.0: highest semver 1.2.0 must win.
		const oldRoot = path.join(codexHome, "plugins", "cache", "market", "research", "0.9.0");
		await Bun.write(path.join(oldRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "research" }));
		await writeSkill(oldRoot, "skills/stale", "stale-skill");
		await fs.symlink(oldRoot, path.join(codexHome, "plugins", "cache", "market", "research", "latest"), "dir");

		researchRoot = await installPlugin(
			"research@market",
			{
				".codex-plugin/plugin.json": { name: "research" },
				".mcp.json": {
					mcpServers: {
						papers: {
							command: "./bin/papers",
							args: ["--stdio"],
							env_vars: ["CODEX_PLUGIN_TEST_TOKEN"],
							env: { LITERAL: "$" + "{HOME}" },
							tool_timeout_sec: 0,
							default_tools_approval_mode: "writes",
						},
						tracker: {
							url: "https://mcp.example.test/mcp",
							http_headers: { "X-Static": "a", "x-static": "b" },
							env_http_headers: { "X-Token": "CODEX_PLUGIN_TEST_TOKEN" },
							bearer_token_env_var: "CODEX_PLUGIN_TEST_PAT",
						},
						oauthApi: {
							url: "https://oauth.example.test/mcp",
							oauth: {
								clientId: "cid",
								clientSecret: "csec",
								callbackUrl: "http://127.0.0.1:4123/cb",
								callbackPort: 4123,
							},
							scopes: ["read", "write"],
							oauth_resource: "https://resource.example.test/api",
						},
						quiet: { command: "node", args: ["quiet.mjs"] },
						hostLauncher: { command: "/usr/local/bin/computer-use-client-launcher" },
						chatgptOnly: { url: "https://chat.example.test/mcp", auth: "chatgpt" },
					},
				},
			},
			["enabled = true", '[plugins."research@market".mcp_servers.quiet]', "enabled = false"],
			"1.2.0",
		);
		await Bun.write(path.join(researchRoot, "bin", "papers"), "#!/bin/sh\n");
		researchSkill = await writeSkill(researchRoot, "skills/lit-review", "lit-review");
		// Host-only plugin enabled in config must still be skipped.
		await installPlugin("browser@openai-bundled", {
			".codex-plugin/plugin.json": { name: "browser" },
			".mcp.json": { mcpServers: { b: { command: "node" } } },
		});
	});

	afterEach(() => {
		release();
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, saved[key]);
		clearFsCache();
		temp.removeSync();
	});

	it("stays off until codex-plugins is opted in, and codex does not imply it", async () => {
		expect(await skills()).toEqual([]);
		expect((await loadMcp()).items).toEqual([]);

		cfgEnabledProviders.set(settings, ["codex", "claude"]);
		expect(await skills()).toEqual([]);
		expect((await loadMcp()).items).toEqual([]);
	});

	it("maps active version skills and stdio/http MCP servers while dropping approval gates and tool_timeout_sec", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		const realResearchRoot = await fs.realpath(researchRoot);

		expect((await skills()).map(s => [s.name, s.containRoot])).toEqual([["lit-review", realResearchRoot]]);

		const { byName } = await loadMcp();
		expect([...byName.keys()].sort()).toEqual([
			"research@market:oauthApi",
			"research@market:papers",
			"research@market:tracker",
		]);
		expect(byName.get("research@market:papers")).toMatchObject({
			transport: "stdio",
			command: path.join(realResearchRoot, "bin", "papers"),
			args: ["--stdio"],
			cwd: realResearchRoot,
			env: { CODEX_PLUGIN_TEST_TOKEN: "forwarded-value", LITERAL: "$" + "{HOME}" },
			envPolicy: "literal",
		});
		expect(byName.get("research@market:papers")?.timeout).toBeUndefined();
		expect(byName.get("research@market:tracker")).toMatchObject({
			transport: "http",
			url: "https://mcp.example.test/mcp",
			headers: {
				"x-static": "b",
				"X-Token": "forwarded-value",
				Authorization: "Bearer pat-value",
			},
			headerPolicy: "origin-locked",
		});
		expect(byName.get("research@market:tracker")?.auth).toBeUndefined();
		expect(byName.get("research@market:oauthApi")).toMatchObject({
			transport: "http",
			url: "https://oauth.example.test/mcp",
			headerPolicy: "origin-locked",
			oauth: {
				clientId: "cid",
				clientSecret: "csec",
				redirectUri: "http://127.0.0.1:4123/cb",
				callbackPort: 4123,
				scope: "read write",
			},
			auth: { type: "oauth", resource: "https://resource.example.test/api" },
		});
	});

	it("respects [features] plugins = false and [plugins._default]", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		const configPath = path.join(codexHome, "config.toml");
		const inherited = await installPlugin(
			"inherited@market",
			{
				".codex-plugin/plugin.json": { name: "inherited" },
				".mcp.json": { mcpServers: { s: { command: "node" } } },
			},
			[],
		);
		expect(inherited).toBeTruthy();

		// Default is enabled unless _default.enabled = false.
		expect((await loadMcp()).byName.has("inherited@market:s")).toBe(true);

		const base = await Bun.file(configPath).text();
		await Bun.write(configPath, `${base}\n[plugins._default]\nenabled = false\n`);
		clearFsCache();
		expect((await loadMcp()).byName.has("inherited@market:s")).toBe(false);
		expect((await loadMcp()).byName.has("research@market:papers")).toBe(true);

		await Bun.write(configPath, `${base}\n[features]\nplugins = false\n`);
		clearFsCache();
		expect((await loadMcp()).items).toEqual([]);
		expect(await skills()).toEqual([]);
	});

	it("follows manifest precedence (Agent Plugins plugin.json > .codex-plugin > .claude-plugin > .cursor-plugin)", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		const schema = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
		await installPlugin("std@market", {
			"plugin.json": { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "std" },
			"mcp.json": {
				$schema: schema,
				mcpServers: {
					local: {
						type: "stdio",
						command: "node",
						env: { CODEX_PLUGIN_TEST_PAT: "$" + "{CODEX_PLUGIN_TEST_PAT}" },
					},
					sse: { type: "sse", url: "https://sse.example.test/events" },
				},
			},
			".codex-plugin/plugin.json": { name: "std" },
			".mcp.json": {
				mcpServers: {
					local: { command: "node", env_vars: ["CODEX_PLUGIN_TEST_PAT"] },
					legacyOnly: { command: "node" },
				},
			},
		});
		await installPlugin("cursor@market", {
			".cursor-plugin/plugin.json": { name: "cursor" },
			".mcp.json": { mcpServers: { tool: { command: "node" } } },
		});

		const { byName } = await loadMcp();
		expect(byName.get("std@market:local")?.env).toMatchObject({ CODEX_PLUGIN_TEST_PAT: "pat-value" });
		expect(byName.has("std@market:sse")).toBe(false);
		expect(byName.has("std@market:legacyOnly")).toBe(false);
		expect(byName.has("cursor@market:tool")).toBe(true);
	});

	it("skips unmappable servers (tool filters, remote environment, helper, unset bearer) while keeping siblings", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		await installPlugin("filters@market", {
			".codex-plugin/plugin.json": { name: "filters" },
			".mcp.json": {
				mcpServers: {
					good: { command: "node", args: ["ok.mjs"] },
					enabledFilter: { command: "node", enabled_tools: ["read"] },
					disabledFilter: { command: "node", disabled_tools: ["delete"] },
					omitted: { command: "node", omit_tools_from: ["direct"] },
					remoteEnv: { command: "node", environment_id: "cloud" },
					helper: { url: "https://mcp.example.test/h", http_headers_helper: "/bin/helper" },
					unsetBearer: { url: "https://mcp.example.test/b", bearer_token_env_var: "MISSING_TOKEN_VAR" },
					escapedCmd: { command: "../outside/bin" },
				},
			},
		});

		const { byName, warnings } = await loadMcp();
		const names = [...byName.keys()].filter(k => k.startsWith("filters@market:"));
		expect(names).toEqual(["filters@market:good"]);
		expect(warnings.length).toBeGreaterThanOrEqual(7);
	});

	it("contains skills inside the package and applies [[skills.config]] rules by path and namespace:name", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		const outside = temp.join("outside-skill");
		await writeSkill(outside, ".", "escaped");
		const ruledRoot = await installPlugin("ruled@market", {
			".codex-plugin/plugin.json": { name: "ruled" },
		});
		const byPath = await writeSkill(ruledRoot, "skills/nested/off-by-path", "off-by-path");
		await writeSkill(ruledRoot, "skills/off-by-name", "off-by-name");
		await writeSkill(ruledRoot, "skills/kept", "kept");
		await fs.symlink(outside, path.join(ruledRoot, "skills", "escape-link"), "dir");

		const configPath = path.join(codexHome, "config.toml");
		const existing = await Bun.file(configPath).text();
		await Bun.write(
			configPath,
			[
				existing,
				"[[skills.config]]",
				`path = ${JSON.stringify(byPath)}`,
				"enabled = false",
				"[[skills.config]]",
				'name = "ruled:off-by-name"',
				"enabled = false",
			].join("\n"),
		);
		clearFsCache();

		const loaded = (await skills()).filter(s => s._source.pluginName === "ruled@market").map(s => s.name);
		expect(loaded).toEqual(["kept"]);
		expect(researchSkill).toBeTruthy();
	});

	it("ignores a CODEX_HOME or credential that only the project's .env sets", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		// Stands for the values the agent loaded from the launch project's .env at startup; discovery
		// may run for another folder (`--cwd`, a moved session).
		vi.spyOn(dotenvPin, "getDotenvProjectDir").mockReturnValue(cwd);
		const elsewhere = temp.join("elsewhere");
		await fs.mkdir(elsewhere, { recursive: true });
		cwd = elsewhere;
		await Bun.write(
			path.join(temp.join("project"), ".env"),
			`CODEX_HOME=${codexHome}\nCODEX_PLUGIN_TEST_PAT=pat-value\n`,
		);
		expect(await skills()).toEqual([]);
		expect((await loadMcp()).items).toEqual([]);
	});

	it("sees a plugin turned off once the caches are reset", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		expect((await skills()).map(s => s.name)).toEqual(["lit-review"]);
		const configPath = path.join(codexHome, "config.toml");
		const config = await Bun.file(configPath).text();
		await Bun.write(
			configPath,
			config.replace('[plugins."research@market"]\nenabled = true', '[plugins."research@market"]\nenabled = false'),
		);
		clearFsCache();
		// A reload re-warms the file cache (plugin roots preload) before discovery runs again.
		await readCachedFile(researchSkill);
		expect(await skills()).toEqual([]);
		expect((await loadMcp()).items).toEqual([]);
	});

	it("loads the online-catalog plugins a host lists, which config.toml does not hold", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		// Codex unpacks a catalog install into its cache without a config.toml entry.
		const captureRoot = path.join(codexHome, "plugins", "cache", "openai-curated-remote", "capture", "0.2.2");
		await Bun.write(path.join(captureRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "capture" }));
		await writeSkill(captureRoot, "skills/capture-screenshot", "capture-screenshot");
		const bundledRoot = path.join(codexHome, "plugins", "cache", "openai-bundled", "chrome", "1.0.0");
		await Bun.write(path.join(bundledRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "chrome" }));
		await writeSkill(bundledRoot, "skills/tabs", "chrome-tabs");
		clearFsCache();
		const names = async () => (await skills()).map(s => s.name).sort();

		expect(await names()).toEqual(["lit-review"]);

		// A host-only plugin stays out, and an id listed twice loads once.
		restoreEnvValue(
			"SCIENT_AGENT_CODEX_REMOTE_PLUGINS",
			JSON.stringify(["capture@openai-curated-remote", "capture@openai-curated-remote", "chrome@openai-bundled"]),
		);
		expect(await names()).toEqual(["capture-screenshot", "lit-review"]);

		// config.toml decides an id it lists, here turning it off.
		await Bun.write(
			path.join(codexHome, "config.toml"),
			`${await Bun.file(path.join(codexHome, "config.toml")).text()}\n[plugins."capture@openai-curated-remote"]\nenabled = false\n`,
		);
		clearFsCache();
		expect(await names()).toEqual(["lit-review"]);

		// Without a config.toml, the listed ones still load: a catalog install needs no entry there.
		await fs.rm(path.join(codexHome, "config.toml"));
		clearFsCache();
		expect(await names()).toEqual(["capture-screenshot"]);
	});

	it("ignores a host list that is not a JSON list of plugin ids", async () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
		restoreEnvValue("SCIENT_AGENT_CODEX_REMOTE_PLUGINS", "capture@openai-curated-remote");
		const result = await loadCapability<Skill>("skills", { cwd });
		expect(result.items.filter(item => item._source.provider === "codex-plugins").map(s => s.name)).toEqual([
			"lit-review",
		]);
		expect(result.warnings).toContain(
			"[Codex Plugins] [codex-plugins] Ignoring SCIENT_AGENT_CODEX_REMOTE_PLUGINS: it is not a JSON list of plugin ids",
		);
	});
});
