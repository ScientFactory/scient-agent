/**
 * Agent Plugins 1.0/1.1 compatibility: which manifests load, how each component's `$schema` must
 * match the manifest's version (§10.1), and where portable hooks come from.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import "@oh-my-pi/pi-coding-agent/discovery";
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
});
