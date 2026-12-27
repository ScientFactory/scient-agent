/**
 * Agent Plugins 1.0/1.1 compatibility: which manifests load, how each component's `$schema` must
 * match the manifest's version (§10.1), and where portable hooks come from.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { initializeWithSettings, loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import {
	type AgentPluginHooks,
	agentPluginHooksCapability,
} from "@oh-my-pi/pi-coding-agent/capability/agent-plugin-hooks";
import type { MCPServer } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import type { Skill } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentPluginManifest, parseAgentPluginMcp } from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format";
import { parseAgentPluginHooks } from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-hooks-format";
import {
	type AgentPluginSchemaDocument,
	type AgentPluginVersion,
	agentPluginSchemaId,
} from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-versions";
import { resolveSessionPluginHooks } from "@oh-my-pi/pi-coding-agent/scient/plugin-hooks";
import { injectPluginDirRoots } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { hostPluginDataDirs, PLUGIN_DATA_DIRS_ENV } from "@oh-my-pi/pi-coding-agent/scient/plugin-data-dirs";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import "@oh-my-pi/pi-coding-agent/discovery";
import * as dotenvPin from "@oh-my-pi/pi-utils/dotenv-pin";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { skillMd, useTempHome, writeFiles, writeRegistry } from "../helpers/tcodingagen30-discovery-plugins";

// Concatenation avoids the noTemplateCurlyInString lint on literal placeholder names.
const PLUGIN_ROOT_VAR = "$" + "{PLUGIN_ROOT}";
const PLUGIN_DATA_VAR = "$" + "{PLUGIN_DATA}";

const doc = (version: AgentPluginVersion, document: AgentPluginSchemaDocument, fields: Record<string, unknown>) =>
	JSON.stringify({ $schema: agentPluginSchemaId(version, document), ...fields });

describe("Agent Plugins versions", () => {
	test("accepts 1.0.0 and 1.1.0 manifests and records the version each targets", () => {
		expect(parseAgentPluginManifest(doc("1.0.0", "plugin", { name: "old" }))).toMatchObject({
			status: "valid",
			manifest: { name: "old", specVersion: "1.0.0" },
		});
		expect(
			parseAgentPluginManifest(
				doc("1.1.0", "plugin", {
					name: "new",
					displayName: "New Plugin",
					privacyPolicyUrl: "https://example.com/privacy",
					termsOfServiceUrl: "https://example.com/terms",
				}),
			),
		).toEqual({
			status: "valid",
			manifest: {
				name: "new",
				specVersion: "1.1.0",
				displayName: "New Plugin",
				privacyPolicyUrl: "https://example.com/privacy",
				termsOfServiceUrl: "https://example.com/terms",
			},
			warnings: [],
		});
	});

	test("treats the 1.1 presentation fields as unknown in a 1.0.0 manifest", () => {
		const result = parseAgentPluginManifest(doc("1.0.0", "plugin", { name: "old", displayName: "Old" }));
		expect(result.status).toBe("valid");
		if (result.status !== "valid") return;
		expect(result.manifest.displayName).toBeUndefined();
		expect(result.warnings.join("\n")).toContain(`"displayName"`);
	});

	test("rejects an unknown future version with a diagnostic naming the supported ones", () => {
		const result = parseAgentPluginManifest(
			JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.2.0/plugin.schema.json", name: "future" }),
		);
		expect(result.status).toBe("invalid");
		if (result.status !== "invalid") return;
		expect(result.reason).toContain("1.2.0");
		expect(result.reason).toContain("1.0.0 and 1.1.0");
	});

	test("makes a malformed extensions object fatal in 1.1 but not in 1.0", () => {
		expect(parseAgentPluginManifest(doc("1.0.0", "plugin", { name: "a", extensions: "nope" })).status).toBe("valid");
		expect(parseAgentPluginManifest(doc("1.1.0", "plugin", { name: "a", extensions: "nope" })).status).toBe(
			"invalid",
		);
		expect(
			parseAgentPluginManifest(doc("1.1.0", "plugin", { name: "a", extensions: { "com.example": 1 } })).status,
		).toBe("invalid");
	});

	test("accepts MCP server extensions only from 1.1", async () => {
		const servers = { srv: { type: "stdio", command: "server", extensions: { "com.example": { on: true } } } };
		const options = { pluginRoot: "/plugin", pluginData: "/data" };
		const v11 = await parseAgentPluginMcp(doc("1.1.0", "mcp", { mcpServers: servers }), {
			...options,
			specVersion: "1.1.0",
		});
		expect(v11).toMatchObject({ status: "ok", servers: [{ name: "srv", command: "server" }] });
		const v10 = await parseAgentPluginMcp(doc("1.0.0", "mcp", { mcpServers: servers }), {
			...options,
			specVersion: "1.0.0",
		});
		expect(v10.status === "ok" ? v10.servers : []).toEqual([]);
		const bad = await parseAgentPluginMcp(
			doc("1.1.0", "mcp", { mcpServers: { srv: { type: "stdio", command: "server", extensions: [] } } }),
			{ ...options, specVersion: "1.1.0" },
		);
		expect(bad.status === "ok" ? bad.servers : []).toEqual([]);
	});

	test("rejects a field named like an inherited object member, and allows such an environment variable", async () => {
		const stdio = { type: "stdio", command: "node" };
		const remote = { type: "streamable-http", url: "https://x.test/mcp" };
		const parsed = await parseAgentPluginMcp(
			doc("1.1.0", "mcp", {
				mcpServers: {
					stdio: { ...stdio, constructor: 1 },
					remote: { ...remote, toString: 1 },
					fine: { ...stdio, env: { constructor: "x" } },
				},
			}),
			{ pluginRoot: "/plugin", pluginData: "/data", specVersion: "1.1.0" },
		);
		if (parsed.status !== "ok") throw new Error(parsed.reason);
		expect(parsed.servers.map(server => server.name)).toEqual(["fine"]);
		expect(parsed.warnings).toEqual([
			'Skipping MCP server "stdio": unknown field "constructor"',
			'Skipping MCP server "remote": unknown field "toString"',
		]);
		const hooks = await parseAgentPluginHooks(
			doc("1.1.0", "hooks", { hooks: { Stop: [{ command: "node", constructor: 1 }] } }),
			{ pluginRoot: "/plugin", pluginData: "/data", specVersion: "1.1.0" },
		);
		if (hooks.status !== "ok") throw new Error(hooks.reason);
		expect(hooks.handlers).toEqual({});
		expect(hooks.warnings).toEqual(['Skipping Stop handler 0: unknown field "constructor"']);
		const manifest = parseAgentPluginManifest(doc("1.1.0", "plugin", { name: "x", valueOf: 1 }));
		expect(manifest.status === "valid" && manifest.warnings).toEqual([
			'Ignoring unknown plugin.json field "valueOf"',
		]);
		const author = doc("1.1.0", "plugin", { name: "x", author: { name: "A", constructor: "x" } });
		expect(parseAgentPluginManifest(author)).toEqual({
			status: "invalid",
			reason: 'unknown "author" field "constructor"',
		});
	});

	test("requires each component's $schema to target the manifest's version", async () => {
		const options = { pluginRoot: "/plugin", pluginData: "/data" };
		const mismatch = await parseAgentPluginMcp(doc("1.0.0", "mcp", { mcpServers: {} }), {
			...options,
			specVersion: "1.1.0",
		});
		expect(mismatch).toMatchObject({ status: "disabled" });
		expect(mismatch.status === "disabled" ? mismatch.reason : "").toContain("plugin.json targets 1.1.0");
		const hooks = await parseAgentPluginHooks(doc("1.0.0", "hooks", { hooks: {} }), {
			...options,
			specVersion: "1.1.0",
		});
		expect(hooks.status).toBe("disabled");
	});
});

describe("hooks.json", () => {
	const root = path.resolve("/plugins/hooked");
	const data = path.resolve("/data/hooked");
	const parse = (fields: Record<string, unknown>) =>
		parseAgentPluginHooks(doc("1.1.0", "hooks", fields), {
			pluginRoot: root,
			pluginData: data,
			specVersion: "1.1.0",
		});

	test("resolves plugin-relative commands and expands placeholders only in args", async () => {
		const result = await parse({
			hooks: {
				PreToolUse: [
					{ command: "./bin/check", args: [`${PLUGIN_ROOT_VAR}/rules.json`, `--data=${PLUGIN_DATA_VAR}`] },
					{ command: "node", extensions: { "com.example": {} } },
				],
			},
		});
		expect(result).toEqual({
			status: "ok",
			handlers: {
				PreToolUse: [
					{ command: path.join(root, "bin", "check"), args: [`${root}/rules.json`, `--data=${data}`] },
					{ command: "node", args: [] },
				],
			},
			warnings: [],
		});
	});

	test("skips only the invalid event members and handlers", async () => {
		const result = await parse({
			hooks: {
				Notification: [{ command: "node" }],
				Stop: [],
				SessionStart: [
					{ command: "../escape" },
					{ command: "bin/check" },
					{ command: "node", args: [1] },
					{ command: "node", extra: true },
					{ command: "node", extensions: { "com.example": "flat" } },
					{ command: "node" },
				],
			},
		});
		expect(result.status).toBe("ok");
		if (result.status !== "ok") return;
		expect(result.handlers).toEqual({ SessionStart: [{ command: "node", args: [] }] });
		expect(result.warnings).toHaveLength(7);
	});

	test.each([
		["unknown top-level field", { hooks: {}, extra: 1 }],
		["non-object hooks", { hooks: [] }],
	])("disables the component for a %s", async (_label, fields) => {
		expect((await parse(fields)).status).toBe("disabled");
	});

	test("rejects a ./ command that leaves the plugin root", async () => {
		const result = await parse({ hooks: { Stop: [{ command: "./../outside" }] } });
		expect(result.status === "ok" ? result.handlers : undefined).toEqual({});
	});
});

describe("plugin hook discovery", () => {
	const ctx = useTempHome("agent-plugins-hooks-");
	const loadHooks = async () =>
		(await loadCapability<AgentPluginHooks>(agentPluginHooksCapability.id, { cwd: ctx.home })).items;
	const install = async (dir: string, files: Record<string, string>) => {
		const root = path.join(ctx.home, "plugins", dir);
		await writeFiles(root, files);
		await writeRegistry(ctx.home, { [`${dir}@market`]: root });
		return root;
	};
	const hooksFile = (version: AgentPluginVersion = "1.1.0") =>
		doc(version, "hooks", { hooks: { SessionStart: [{ command: "./hooks/start", args: [PLUGIN_DATA_VAR] }] } });

	test("loads a 1.1 plugin's hooks with a ready data directory", async () => {
		const root = await install("hooked", {
			"plugin.json": doc("1.1.0", "plugin", { name: "hooked", displayName: "Hooked Plugin" }),
			"hooks.json": hooksFile(),
		});
		const [hooks] = await loadHooks();
		expect(hooks).toMatchObject({
			name: "hooked",
			displayName: "Hooked Plugin",
			root,
			_source: { provider: "agent-plugins" },
		});
		expect(hooks.handlers.SessionStart).toEqual([{ command: path.join(root, "hooks", "start"), args: [hooks.data] }]);
		expect((await fs.stat(hooks.data)).isDirectory()).toBe(true);
	});

	test("ignores hooks.json in a 1.0.0 package, which has no hooks component", async () => {
		await install("legacy", { "plugin.json": doc("1.0.0", "plugin", { name: "legacy" }), "hooks.json": hooksFile() });
		expect(await loadHooks()).toEqual([]);
	});

	test("disables only the hooks of a plugin whose hooks.json targets another version", async () => {
		await install("mixed", {
			"plugin.json": doc("1.1.0", "plugin", { name: "mixed" }),
			"hooks.json": hooksFile("1.0.0"),
			"skills/greet/SKILL.md": skillMd("name: greet\ndescription: Greet the user"),
		});
		expect(await loadHooks()).toEqual([]);
		const skills = await loadCapability<Skill>("skills", { cwd: ctx.home });
		expect(skills.items.some(skill => skill.name === "greet")).toBe(true);
	});

	test("loads hooks from a --plugin-dir root", async () => {
		const root = path.join(ctx.home, "dev", "local-hooks");
		await writeFiles(root, {
			"plugin.json": doc("1.1.0", "plugin", { name: "local-hooks" }),
			"hooks.json": hooksFile(),
		});
		try {
			await injectPluginDirRoots(ctx.home, [root], ctx.home);
			expect((await loadHooks()).map(hooks => hooks.name)).toEqual(["local-hooks"]);
		} finally {
			await injectPluginDirRoots(ctx.home, []);
		}
	});

	test("a worker inherits injected hooks even without the parent discovery cache", async () => {
		const root = path.join(ctx.home, "dev", "guard");
		await writeFiles(root, { "plugin.json": doc("1.1.0", "plugin", { name: "guard" }), "hooks.json": hooksFile() });
		const options = { cwd: ctx.home, discoveryDisabled: false };
		await injectPluginDirRoots(ctx.home, [root], ctx.home);
		const parent = await resolveSessionPluginHooks({ ...options, isSubagent: false });
		await injectPluginDirRoots(ctx.home, []);
		expect(parent?.hooks.plugins.map(p => p.name)).toEqual(["guard"]);
		const worker = await resolveSessionPluginHooks({
			...options,
			isSubagent: true,
			inherited: [structuredClone(parent!.carrier)],
			rootSessionId: "root",
		});
		expect(worker?.hooks.plugins).toEqual(parent!.hooks.plugins);
	});

	test("keeps a 1.1 plugin's MCP servers when only its hooks are disabled", async () => {
		await install("servers", {
			"plugin.json": doc("1.1.0", "plugin", { name: "servers" }),
			"hooks.json": "{ not json",
			"mcp.json": doc("1.1.0", "mcp", {
				mcpServers: { api: { type: "streamable-http", url: "https://x.test/mcp" } },
			}),
		});
		const mcps = await loadCapability<MCPServer>("mcps", { cwd: ctx.home });
		expect(mcps.items.some(server => server.name === "servers:api")).toBe(true);
		const hooks = await loadCapability<AgentPluginHooks>(agentPluginHooksCapability.id, { cwd: ctx.home });
		expect(hooks.items).toEqual([]);
		expect((hooks.warnings ?? []).join("\n")).toContain("Hooks disabled");
	});
});

describe("Codex plugin hooks", () => {
	const ctx = useTempHome("codex-plugin-hooks-");
	let release: () => void;

	beforeEach(() => {
		release = initializeWithSettings(Settings.isolated());
		restoreEnvValue("CODEX_HOME", path.join(ctx.home, "codex-home"));
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex-plugins");
	});
	afterEach(() => {
		restoreEnvValue("CODEX_HOME", undefined);
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", undefined);
		release();
	});

	test("one standard and Codex install register each hook and server once", async () => {
		const home = path.join(ctx.home, "codex-home");
		const root = path.join(home, "plugins", "cache", "market", "guard", "1.0.0");
		const files = {
			"plugin.json": doc("1.1.0", "plugin", { name: "guard" }),
			"hooks.json": doc("1.1.0", "hooks", { hooks: { Stop: [{ command: "node" }] } }),
			"mcp.json": doc("1.1.0", "mcp", { mcpServers: { api: { type: "stdio", command: "node" } } }),
		};
		await writeFiles(root, files);
		await Bun.write(path.join(home, "config.toml"), '[plugins."guard@market"]\nenabled = true\n');
		const other = path.join(ctx.home, "other");
		await writeFiles(other, files);
		await writeRegistry(ctx.home, { "guard@local": other });
		clearFsCache();
		const hooks = await loadCapability<AgentPluginHooks>(agentPluginHooksCapability.id, { cwd: ctx.home });
		const mcps = await loadCapability<MCPServer>("mcps", { cwd: ctx.home });
		expect([hooks.items.map(h => h.name), mcps.items.map(m => m.name)]).toEqual([["guard"], ["guard:api"]]);
	});

	test("loads the hooks of an installed standard package", async () => {
		const codexHome = path.join(ctx.home, "codex-home");
		const root = path.join(codexHome, "plugins", "cache", "market", "guard", "1.0.0");
		await writeFiles(root, {
			"plugin.json": doc("1.1.0", "plugin", { name: "guard" }),
			"hooks.json": doc("1.1.0", "hooks", { hooks: { PreToolUse: [{ command: "node" }] } }),
		});
		await Bun.write(path.join(codexHome, "config.toml"), `[plugins."guard@market"]\nenabled = true\n`);
		clearFsCache();
		const result = await loadCapability<AgentPluginHooks>(agentPluginHooksCapability.id, { cwd: ctx.home });
		const codex = result.items.filter(item => item._source.provider === "codex-plugins");
		expect(codex).toMatchObject([{ name: "guard", handlers: { PreToolUse: [{ command: "node" }] } }]);
		expect((await fs.stat(codex[0].data)).isDirectory()).toBe(true);
	});

	test("a mapped package's hooks and MCP servers use the host's data directory", async () => {
		const codexHome = path.join(ctx.home, "codex-home");
		const root = path.join(codexHome, "plugins", "cache", "market", "guard", "1.0.0");
		await writeFiles(root, {
			"plugin.json": doc("1.1.0", "plugin", { name: "guard" }),
			"hooks.json": doc("1.1.0", "hooks", { hooks: { PreToolUse: [{ command: "node", args: [PLUGIN_DATA_VAR] }] } }),
			"mcp.json": doc("1.1.0", "mcp", {
				mcpServers: { api: { type: "stdio", command: "node", args: [PLUGIN_DATA_VAR] } },
			}),
		});
		await Bun.write(path.join(codexHome, "config.toml"), `[plugins."guard@market"]\nenabled = true\n`);
		const data = path.join(ctx.home, "host-data");
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [root]: data }));
		clearFsCache();
		try {
			const hooks = await loadCapability<AgentPluginHooks>(agentPluginHooksCapability.id, { cwd: ctx.home });
			const mcps = await loadCapability<MCPServer>("mcps", { cwd: ctx.home });
			const codexHooks = hooks.all.find(item => item._source.provider === "codex-plugins");
			expect(codexHooks).toMatchObject({ data, handlers: { PreToolUse: [{ args: [data] }] } });
			expect(mcps.items).toMatchObject([{ args: [data], env: { PLUGIN_DATA: data } }]);

			// A directory that cannot be created disables only this plugin's servers, with a reason.
			await Bun.write(path.join(ctx.home, "a-file"), "");
			const blocked = path.join(ctx.home, "a-file", "data");
			restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [root]: blocked }));
			const failed = await loadCapability<MCPServer>("mcps", { cwd: ctx.home });
			expect(failed.items).toEqual([]);
			expect((failed.warnings ?? []).join("\n")).toContain("guard@market: MCP disabled: cannot create");
		} finally {
			restoreEnvValue(PLUGIN_DATA_DIRS_ENV, undefined);
		}
	});
});

describe("host plugin data directories", () => {
	const ctx = useTempHome("agent-plugins-data-dirs-");
	afterEach(async () => {
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, undefined);
		await injectPluginDirRoots(ctx.home, []);
	});

	const pluginDir = async (name: string) => {
		const root = path.join(ctx.home, "layer", name);
		await writeFiles(root, {
			"plugin.json": doc("1.1.0", "plugin", { name }),
			"hooks.json": doc("1.1.0", "hooks", { hooks: { SessionStart: [{ command: "node" }] } }),
			"mcp.json": doc("1.1.0", "mcp", {
				mcpServers: { api: { type: "stdio", command: "node", args: [PLUGIN_DATA_VAR] } },
			}),
		});
		return root;
	};
	const load = async () => ({
		hooks: await loadCapability<AgentPluginHooks>(agentPluginHooksCapability.id, { cwd: ctx.home }),
		mcps: await loadCapability<MCPServer>("mcps", { cwd: ctx.home }),
	});

	test("a host mapping alone contributes only hooks, using the shared data directory", async () => {
		const shared = await pluginDir("shared");
		await writeFiles(shared, { "skills/notes/SKILL.md": skillMd("name: notes\ndescription: Notes") });
		const data = path.join(ctx.home, "shared-data");
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [shared]: data }));
		const { hooks, mcps } = await load();
		// The root keeps the host's own spelling, also where the comparison ignores case.
		expect(hooks.items).toMatchObject([{ name: "shared", root: await fs.realpath(shared), data }]);
		expect(mcps.items).toEqual([]);
		expect((await loadCapability<Skill>("skills", { cwd: ctx.home })).items.some(item => item.name === "notes")).toBe(
			false,
		);
	});

	test("gives a listed --plugin-dir root the host's data directory for its hooks and MCP servers", async () => {
		const shared = await pluginDir("shared");
		const own = await pluginDir("own");
		const hostData = path.join(ctx.home, "host-data", "shared");
		// The host may spell the root differently: a trailing separator, and on Windows another case.
		const spelled = `${process.platform === "win32" ? shared.toUpperCase() : shared}${path.sep}`;
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [spelled]: hostData }));
		await injectPluginDirRoots(ctx.home, [shared, own], ctx.home);
		const { hooks, mcps } = await load();

		const sharedHooks = hooks.items.find(item => item.name === "shared");
		const ownHooks = hooks.items.find(item => item.name === "own");
		// The listed root is the --plugin-dir root, not a second copy of it.
		expect(hooks.all.filter(item => item.name === "shared")).toHaveLength(1);
		expect(sharedHooks?.root).toBe(await fs.realpath(shared));
		expect(sharedHooks?.data).toBe(hostData);
		expect((await fs.stat(hostData)).isDirectory()).toBe(true);
		expect(mcps.items.find(server => server.name === "shared:api")).toMatchObject({
			args: [hostData],
			env: { PLUGIN_DATA: hostData },
		});
		// An unlisted root keeps the directory derived under the agent home.
		expect(ownHooks?.data).toBeDefined();
		expect(ownHooks?.data).not.toBe(hostData);
		expect(ownHooks?.data.startsWith(ctx.home)).toBe(true);
		expect(mcps.items.find(server => server.name === "own:api")?.env?.PLUGIN_DATA).toBe(ownHooks?.data);
		expect(mcps.warnings ?? []).toEqual([]);
	});

	test("reports a root it cannot load once, whether or not the root also comes from --plugin-dir", async () => {
		const broken = path.join(ctx.home, "layer", "broken");
		await writeFiles(broken, { "plugin.json": doc("1.1.0", "plugin", { name: "broken" }).replace("1.1.0", "9.9.9") });
		const missing = path.join(ctx.home, "layer", "missing");
		const data = path.join(ctx.home, "data");
		const reports = async (root: string) => {
			const loads = [
				await loadCapability<Skill>("skills", { cwd: ctx.home }),
				await loadCapability<AgentPluginHooks>(agentPluginHooksCapability.id, { cwd: ctx.home }),
				await loadCapability<MCPServer>("mcps", { cwd: ctx.home }),
			];
			return loads.flatMap(load => load.warnings ?? []).filter(warning => warning.includes(root));
		};
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [broken]: data, [missing]: data }));
		expect(await reports(broken)).toEqual([expect.stringContaining("9.9.9")]);
		expect(await reports(missing)).toEqual([expect.stringContaining("not an Agent Plugins package")]);

		await injectPluginDirRoots(ctx.home, [broken], ctx.home);
		expect(await reports(broken)).toHaveLength(1);
	});

	test("ignores a map only the project's .env sets", async () => {
		const shared = await pluginDir("shared");
		const value = JSON.stringify({ [shared]: path.join(ctx.home, "project-data") });
		const project = path.join(ctx.home, "project");
		await writeFiles(project, { ".env": `${PLUGIN_DATA_DIRS_ENV}='${value}'\n` });
		// Stands for the value the runtime loaded from the launch folder's .env.
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, value);
		const spy = spyOn(dotenvPin, "getDotenvProjectDir").mockReturnValue(project);
		try {
			expect(hostPluginDataDirs()).toMatchObject({ roots: [], warnings: [] });
			expect((await load()).hooks.items).toEqual([]);
		} finally {
			spy.mockRestore();
		}
		expect(hostPluginDataDirs().roots).toEqual([shared]);
	});

	test("ignores an invalid value or entry with one warning and keeps the valid entries", async () => {
		const shared = await pluginDir("shared");
		const hostData = path.join(ctx.home, "host-data", "shared");
		restoreEnvValue(
			PLUGIN_DATA_DIRS_ENV,
			JSON.stringify({ [shared]: hostData, "relative/root": hostData, [path.join(ctx.home, "x")]: "data" }),
		);
		await injectPluginDirRoots(ctx.home, [shared], ctx.home);
		const { hooks, mcps } = await load();
		expect(hooks.items.find(item => item.name === "shared")?.data).toBe(hostData);
		const ignored = (mcps.warnings ?? []).filter(warning => warning.includes(PLUGIN_DATA_DIRS_ENV));
		expect(ignored).toHaveLength(2);
		expect(ignored[0]).toContain('"relative/root"');

		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, "{ not json");
		expect(hostPluginDataDirs().warnings).toEqual([
			`Ignoring ${PLUGIN_DATA_DIRS_ENV}: it is not a JSON object mapping plugin roots to data directories`,
		]);
		expect(hostPluginDataDirs({ [PLUGIN_DATA_DIRS_ENV]: "[]" }).warnings).toHaveLength(1);
		expect(hostPluginDataDirs({}).warnings).toEqual([]);
	});
});
