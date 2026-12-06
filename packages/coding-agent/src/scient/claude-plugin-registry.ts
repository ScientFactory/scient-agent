/**
 * Claude Code's own plugin registry (`<claude-config>/plugins/installed_plugins.json`), read
 * into the shared plugin roots when the `claude-plugins` source is opted in.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { tryParseJson } from "@oh-my-pi/pi-utils";
import { readFile } from "../capability/fs";
import type { LoadContext } from "../capability/types";
import { resolveClaudePaths } from "../config/claude-paths";
import {
	type ClaudePluginEntry,
	type ClaudePluginRoot,
	type ClaudePluginsRegistry,
	parseClaudePluginsRegistry,
} from "../discovery/helpers";
import { isUserSourceEnabled } from "./discovery-sources";

export interface ClaudeRegistry {
	registryPath: string;
	/** Claude Code's settings layers, whose `enabledPlugins` switch installs on and off. */
	settingsPaths: string[];
	/** Canonical project directory that project and local installs must match. */
	project: string | null;
}

type PushRegistryRoots = (
	registry: ClaudePluginsRegistry,
	into: ClaudePluginRoot[],
	warnings: string[],
	options: { dedupeInstallPaths: boolean },
) => void;

async function canonicalPath(dir: string): Promise<string | null> {
	try {
		return await fs.promises.realpath(path.resolve(dir));
	} catch {
		return null;
	}
}

/** The Claude Code registry and settings files to read, or undefined when the source is not opted in. */
export async function resolveClaudeRegistry(
	home: string,
	cwd: string | undefined,
	projectRegistry: string | null,
	ctx: LoadContext | undefined,
): Promise<ClaudeRegistry | undefined> {
	if (!isUserSourceEnabled("claude-plugins", ctx)) return undefined;
	const configDir = resolveClaudePaths(home).configDir;
	// A project registry sits at <root>/.scient-agent/plugins/installed_plugins.json.
	const projectRoot = projectRegistry ? path.dirname(path.dirname(path.dirname(projectRegistry))) : cwd;
	const [project, canonicalCwd] = await Promise.all([
		projectRoot ? canonicalPath(projectRoot) : null,
		cwd ? canonicalPath(cwd) : null,
	]);
	const settingsPaths = [path.join(configDir, "settings.json")];
	for (const dir of new Set([project, canonicalCwd])) {
		if (dir)
			settingsPaths.push(
				path.join(dir, ".claude", "settings.json"),
				path.join(dir, ".claude", "settings.local.json"),
			);
	}
	return { registryPath: path.join(configDir, "plugins", "installed_plugins.json"), settingsPaths, project };
}

/** `enabledPlugins` toggles merged across the settings layers, later files winning. */
async function readEnabledPlugins(files: readonly string[]): Promise<Map<string, boolean>> {
	const enabled = new Map<string, boolean>();
	for (const file of files) {
		const map = tryParseJson<{ enabledPlugins?: unknown }>((await readFile(file)) ?? "")?.enabledPlugins;
		if (!map || typeof map !== "object" || Array.isArray(map)) continue;
		for (const [id, value] of Object.entries(map)) {
			if (typeof value === "boolean") enabled.set(id, value);
		}
	}
	return enabled;
}

/**
 * Append Claude Code's installs to `roots`. Ids in Scient's own registries win, even disabled
 * installs. `enabledPlugins: false` hides an install; `true` also opts a project or local
 * install recorded for another directory into this project.
 */
export async function appendClaudeRegistryRoots(
	registry: ClaudeRegistry,
	nativeRegistryPaths: readonly (string | null)[],
	roots: ClaudePluginRoot[],
	warnings: string[],
	pushRegistryRoots: PushRegistryRoots,
): Promise<void> {
	const content = await readFile(registry.registryPath);
	if (!content) return;
	const parsed = parseClaudePluginsRegistry(content);
	if (!parsed) {
		warnings.push(`Failed to parse Claude Code plugin registry: ${registry.registryPath}`);
		return;
	}
	const nativeIds = new Set<string>();
	for (const file of nativeRegistryPaths) {
		const native = file && parseClaudePluginsRegistry((await readFile(file)) ?? "");
		for (const id of Object.keys(native ? native.plugins : {})) nativeIds.add(id);
	}
	const enabled = await readEnabledPlugins(registry.settingsPaths);
	const projectPaths = new Map<string, Promise<string | null>>();
	const inProject = async (entry: ClaudePluginEntry, override: boolean | undefined) => {
		if (override === true || (entry.scope !== "local" && entry.scope !== "project")) return true;
		if (!entry.projectPath || !registry.project) return false;
		let entryPath = projectPaths.get(entry.projectPath);
		if (!entryPath) projectPaths.set(entry.projectPath, (entryPath = canonicalPath(entry.projectPath)));
		return (await entryPath) === registry.project;
	};
	const plugins: Record<string, ClaudePluginEntry[]> = {};
	for (const [id, entries] of Object.entries(parsed.plugins)) {
		const override = enabled.get(id);
		if (nativeIds.has(id) || override === false || !Array.isArray(entries)) continue;
		const kept: ClaudePluginEntry[] = [];
		for (const entry of entries) if (await inProject(entry, override)) kept.push(entry);
		plugins[id] = kept;
	}
	const start = roots.length;
	pushRegistryRoots({ ...parsed, plugins }, roots, warnings, { dedupeInstallPaths: false });
	for (const root of roots.slice(start)) root.origin = "claude";
}
