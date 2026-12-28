import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { initializeWithSettings, loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { Skill } from "@oh-my-pi/pi-coding-agent/capability/skill";
import { cfgDisabledProviders, cfgEnabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { isUserSourceEnabled } from "@oh-my-pi/pi-coding-agent/scient/discovery-sources";
import { TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";
import "@oh-my-pi/pi-coding-agent/discovery/claude-plugins";

describe("host discovery source additions", () => {
	let settings: Settings;
	let release: () => void;
	let savedSources: string | undefined;
	let savedClaudeDir: string | undefined;

	beforeEach(() => {
		savedSources = process.env.SCIENT_AGENT_ENABLE_SOURCES;
		savedClaudeDir = process.env.CLAUDE_CONFIG_DIR;
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", undefined);
		restoreEnvValue("CLAUDE_CONFIG_DIR", undefined);
		settings = Settings.isolated();
		release = initializeWithSettings(settings);
	});

	afterEach(() => {
		release();
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", savedSources);
		restoreEnvValue("CLAUDE_CONFIG_DIR", savedClaudeDir);
		vi.restoreAllMocks();
	});

	it("unions comma/whitespace-separated host sources with settings opt-ins", () => {
		cfgEnabledProviders.set(settings, ["codex-plugins"]);
		expect(isUserSourceEnabled("claude-plugins")).toBe(false);
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "cursor,\n claude-plugins\t");
		expect(isUserSourceEnabled("claude-plugins")).toBe(true);
		expect(isUserSourceEnabled("codex-plugins")).toBe(true);
		expect(cfgEnabledProviders.get(settings)).toEqual(["codex-plugins"]);
	});

	it("lets disabledProviders override a host opt-in and the claude alias", () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "claude,codex-plugins");
		expect(isUserSourceEnabled("claude-plugins")).toBe(true);
		cfgDisabledProviders.set(settings, ["claude-plugins", "codex-plugins"]);
		expect(isUserSourceEnabled("claude-plugins")).toBe(false);
		expect(isUserSourceEnabled("codex-plugins")).toBe(false);
	});

	it("does not let codex imply codex-plugins or a malformed wildcard enable anything", () => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "codex .claude-plugins *invalid");
		expect(isUserSourceEnabled("codex-plugins")).toBe(false);
		expect(isUserSourceEnabled("claude-plugins")).toBe(false);
	});

	it.each(["*", "all"])("honors the %s wildcard without overriding a disable", value => {
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", value);
		cfgDisabledProviders.set(settings, ["codex-plugins"]);
		expect(isUserSourceEnabled("claude-plugins")).toBe(true);
		expect(isUserSourceEnabled("codex-plugins")).toBe(false);
	});

	it("discovers a user Claude plugin through the host opt-in, including the claude alias", async () => {
		using temp = TempDir.createSync("scient-source-plugin-");
		const home = temp.join("home");
		const cwd = temp.join("project");
		const plugin = path.join(home, ".claude", "plugins", "cache", "market", "demo", "1.0.0");
		const skillPath = path.join(plugin, "skills", "host-demo", "SKILL.md");
		await fs.mkdir(cwd, { recursive: true });
		await Bun.write(
			skillPath,
			"---\nname: host-demo\ndescription: Host-enabled plugin skill\n---\nUse this skill.\n",
		);
		await Bun.write(
			path.join(home, ".claude", "plugins", "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: { "demo@market": [{ scope: "user", installPath: plugin, version: "1.0.0" }] },
			}),
		);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		clearClaudePluginRootsCache();
		clearFsCache();
		const discover = async () => {
			const result = await loadCapability<Skill>("skills", { cwd, agentDir: temp.join("agent") });
			return result.items.find(skill => skill.name === "host-demo");
		};
		try {
			expect(await discover()).toBeUndefined();
			restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "claude-plugins");
			expect((await discover())?._source.provider).toBe("claude-plugins");
			restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "claude");
			expect((await discover())?.path).toBe(skillPath);
			await Bun.write(
				path.join(cwd, ".scient-agent", "plugins", "installed_plugins.json"),
				JSON.stringify({
					version: 2,
					plugins: {
						"demo@market": [{ scope: "project", installPath: plugin, version: "1.0.0", enabled: false }],
					},
				}),
			);
			clearClaudePluginRootsCache();
			clearFsCache();
			expect(await discover()).toBeUndefined();
			await fs.rm(path.join(cwd, ".scient-agent"), { recursive: true });
			clearClaudePluginRootsCache();
			clearFsCache();
			expect((await discover())?.path).toBe(skillPath);
			cfgDisabledProviders.set(settings, ["claude-plugins"]);
			expect(await discover()).toBeUndefined();
		} finally {
			clearClaudePluginRootsCache();
			clearFsCache();
		}
	});

	it("follows Claude Code's enabledPlugins and project-bound installs", async () => {
		using temp = TempDir.createSync("scient-source-claude-settings-");
		const home = temp.join("home");
		const cwd = temp.join("project");
		const other = temp.join("other");
		await fs.mkdir(other, { recursive: true });
		const plugins: Record<string, object[]> = {};
		const install = async (name: string, entry: object) => {
			const dir = path.join(home, ".claude", "plugins", "cache", "market", name);
			await Bun.write(
				path.join(dir, "skills", name, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${name}\n---\nUse it.\n`,
			);
			plugins[`${name}@market`] = [{ installPath: dir, version: "1.0.0", ...entry }];
		};
		await install("user-on", { scope: "user" });
		await install("user-off", { scope: "user" });
		await install("here", { scope: "local", projectPath: cwd });
		await install("elsewhere", { scope: "local", projectPath: other });
		await install("opted-in", { scope: "project", projectPath: other });
		await Bun.write(
			path.join(home, ".claude", "plugins", "installed_plugins.json"),
			JSON.stringify({ version: 2, plugins }),
		);
		await Bun.write(
			path.join(home, ".claude", "settings.json"),
			JSON.stringify({ enabledPlugins: { "user-off@market": false } }),
		);
		await Bun.write(
			path.join(cwd, ".claude", "settings.local.json"),
			JSON.stringify({ enabledPlugins: { "opted-in@market": true, "user-on@market": false } }),
		);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", "claude-plugins");
		clearClaudePluginRootsCache();
		clearFsCache();
		const savedTrust = process.env.OMP_UNTRUSTED_PROJECT;
		const discover = async () => {
			const result = await loadCapability<Skill>("skills", { cwd, agentDir: temp.join("agent") });
			return result.items
				.filter(skill => skill._source.provider === "claude-plugins")
				.map(s => s.name)
				.sort();
		};
		try {
			expect(await discover()).toEqual(["here", "opted-in"]);
			restoreEnvValue("OMP_UNTRUSTED_PROJECT", "1");
			clearClaudePluginRootsCache();
			clearFsCache();
			expect(await discover()).toEqual(["user-on"]);
		} finally {
			restoreEnvValue("OMP_UNTRUSTED_PROJECT", savedTrust);
			clearClaudePluginRootsCache();
			clearFsCache();
		}
	});
});
