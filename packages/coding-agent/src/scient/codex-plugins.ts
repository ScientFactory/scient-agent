/**
 * Discovery provider for installed, enabled Codex plugins (`$CODEX_HOME/config.toml`, the plugins a
 * host lists from Codex's online catalogs, and `$CODEX_HOME/plugins/cache/<marketplace>/<name>/<version>`).
 *
 * Opt-in user source `codex-plugins` (`enabledProviders` or `SCIENT_AGENT_ENABLE_SOURCES`).
 * Maps what Codex runs onto Oh My Pi's standard skill and MCP server models, skipping only
 * host-only OpenAI plugins and servers OMP cannot express.
 */
import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { filterChildShellEnv, getPluginsDir, isRecord, logger, parseFrontmatter } from "@oh-my-pi/pi-utils";
import { getDotenvProjectDir } from "@oh-my-pi/pi-utils/dotenv-pin";
import { registerProvider } from "../capability";
import { type AgentPluginHooks, agentPluginHooksCapability } from "../capability/agent-plugin-hooks";
import { readDirEntries, readFile } from "../capability/fs";
import { type MCPServer, mcpCapability } from "../capability/mcp";
import { type Skill, type SkillFrontmatter, skillCapability } from "../capability/skill";
import type { LoadContext, LoadResult } from "../capability/types";
import { classifyAgentPluginRoot, parseAgentPluginMcp } from "../discovery/agent-plugin-format";
import { isContainedResolved, realpathIfExists, resolveContainedPath } from "../discovery/contained-path";
import { loadAgentPluginHooks } from "../discovery/agent-plugins";
import { compareSkillOrder, createSourceMeta } from "../discovery/helpers";
import { isUserSourceEnabled } from "./discovery-sources";
import { hostPluginDataDirs } from "./plugin-data-dirs";

const PROVIDER_ID = "codex-plugins";
const DISPLAY_NAME = "Codex Plugins";
/** Below the `codex` provider (70), so a person's own `~/.codex` skills and servers win. */
const PRIORITY = 65;
const LOCAL_VERSION = "local";
const IS_WINDOWS = process.platform === "win32";

/** Manifest precedence inside a legacy Codex plugin package. */
const LEGACY_MANIFESTS = [
	".codex-plugin/plugin.json",
	".claude-plugin/plugin.json",
	".cursor-plugin/plugin.json",
] as const;

/** Plugins that only run inside OpenAI's own host apps. */
const HOST_PLUGINS = new Set([
	"browser@openai-bundled",
	"chrome@openai-bundled",
	"codex-app-tools@openai-bundled",
	"computer-use@openai-bundled",
	"unified-computer-use@openai-bundled",
]);

/**
 * Plugins Codex installed from OpenAI's online catalogs. Codex keeps them with the ChatGPT account,
 * not in `config.toml`, so a host that reads Codex's own listing names the ones installed and turned
 * on, as a JSON array of `<name>@<marketplace>` ids. They load from the plugin cache like the plugins
 * `config.toml` lists; an id `config.toml` also lists follows `config.toml`.
 */
const HOST_LISTED_PLUGINS_ENV = "SCIENT_AGENT_CODEX_REMOTE_PLUGINS";

/** OpenAI's launcher for its signed Computer Use client, which serves only Codex. */
const HOST_LAUNCHER = "computer-use-client-launcher";

const MAX_SKILL_SCAN_DEPTH = 6;
const MAX_SKILL_DIRS = 2000;
const SEMVER =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

interface CodexPlugin {
	id: string;
	name: string;
	marketplace: string;
	root: string;
	format: "standard" | "legacy";
	manifestPath: string;
	manifest: Record<string, unknown>;
	config: Record<string, unknown>;
}

interface SkillRule {
	selector: { path: string } | { name: string };
	enabled: boolean;
}

interface PluginList {
	plugins: CodexPlugin[];
	warnings: string[];
	skillRules: SkillRule[];
}

const isStringList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every(item => typeof item === "string");

const isStringMap = (value: unknown): value is Record<string, string> =>
	isRecord(value) && Object.values(value).every(item => typeof item === "string");

const isPathSegment = (value: string): boolean =>
	value.length > 0 && value !== "." && value !== ".." && !/[\\/]/.test(value);

function sameEnvName(left: string, right: string): boolean {
	return IS_WINDOWS ? left.toUpperCase() === right.toUpperCase() : left === right;
}

function envValue(env: Record<string, string>, name: string): string | undefined {
	if (!IS_WINDOWS) return env[name];
	const key = Object.keys(env).find(candidate => sameEnvName(candidate, name));
	return key === undefined ? undefined : env[key];
}

function codexSystemConfigPath(): string {
	return IS_WINDOWS
		? path.join(process.env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex", "config.toml")
		: "/etc/codex/config.toml";
}

async function lstatOrNull(file: string): Promise<Stats | null> {
	try {
		return await fs.lstat(file);
	} catch {
		return null;
	}
}

function compareVersions(a: string, b: string): number {
	const aIsSemver = SEMVER.test(a);
	const bIsSemver = SEMVER.test(b);
	if (aIsSemver && bIsSemver) {
		const order = Bun.semver.order(a, b);
		return order !== 0 ? order : a.localeCompare(b);
	}
	if (aIsSemver !== bIsSemver) return aIsSemver ? 1 : -1;
	return a.localeCompare(b);
}

/** Pick `local` while present, else the highest installed version directory (ignoring symlinks like `latest`). */
async function activeVersion(pluginBase: string): Promise<string | null> {
	const versions = (await readDirEntries(pluginBase))
		.filter((entry: Dirent) => entry.isDirectory() && isPathSegment(entry.name))
		.map(entry => entry.name);
	if (versions.includes(LOCAL_VERSION)) return LOCAL_VERSION;
	return versions.sort(compareVersions).at(-1) ?? null;
}

function mergeLayers(lower: Record<string, unknown>, higher: Record<string, unknown>): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...lower };
	for (const [key, value] of Object.entries(higher)) {
		const below = merged[key];
		merged[key] = isRecord(below) && isRecord(value) ? mergeLayers(below, value) : value;
	}
	return merged;
}

/** A missing file reads as empty, since online-catalog installs need no entry; invalid TOML reads as `null`. */
async function readToml(file: string, warnings: string[]): Promise<Record<string, unknown> | null> {
	const raw = await readFile(file);
	if (raw === null) return {};
	try {
		const parsed = Bun.TOML.parse(raw);
		return isRecord(parsed) ? parsed : null;
	} catch (error) {
		warnings.push(`[codex-plugins] Invalid TOML in ${file}: ${String(error)}`);
		return null;
	}
}

/** Validate a `./`-relative manifest path without `..` (treating `\` as a separator on Windows only). */
function manifestRelative(value: unknown): string | null {
	if (typeof value !== "string" || !value.startsWith("./")) return null;
	const parts = (IS_WINDOWS ? value.slice(2).split(/[\\/]/) : value.slice(2).split("/")).filter(Boolean);
	if (parts.length === 0 || parts.some(part => part === "." || part === "..")) return null;
	return path.join(...parts);
}

async function packagePath(
	plugin: CodexPlugin,
	relative: string,
	label: string,
	warnings: string[],
): Promise<string | null> {
	const candidate = path.join(plugin.root, relative);
	const resolved = await resolveContainedPath(plugin.root, candidate);
	if (resolved.status === "outside") {
		warnings.push(`[codex-plugins] Ignoring ${label} path outside ${plugin.id}: ${relative}`);
		return null;
	}
	return resolved.status === "ok" ? resolved.realPath : null;
}

async function readLegacyManifest(
	root: string,
	id: string,
	warnings: string[],
	manifests: readonly string[] = LEGACY_MANIFESTS,
): Promise<{ manifestPath: string; manifest: Record<string, unknown> } | null> {
	for (const relative of manifests) {
		const manifestPath = path.join(root, relative);
		const folder = await lstatOrNull(path.dirname(manifestPath));
		if (folder === null) continue;
		if (!folder.isDirectory()) {
			warnings.push(`[codex-plugins] Ignoring ${id}: ${path.dirname(relative)} is not a folder`);
			return null;
		}
		const stat = await lstatOrNull(manifestPath);
		if (stat === null) continue;
		if (!stat.isFile()) {
			warnings.push(`[codex-plugins] Ignoring ${id}: ${relative} is not a regular file`);
			return null;
		}
		let parsed: unknown = null;
		try {
			parsed = JSON.parse((await readFile(manifestPath)) ?? "");
		} catch {}
		if (!isRecord(parsed)) {
			warnings.push(`[codex-plugins] Invalid plugin.json for ${id}: ${manifestPath}`);
			return null;
		}
		return { manifestPath, manifest: parsed };
	}
	warnings.push(`[codex-plugins] No plugin.json for ${id} in ${root}`);
	return null;
}

async function readPlugin(
	home: string,
	id: string,
	config: Record<string, unknown>,
	warnings: string[],
): Promise<CodexPlugin | null> {
	const at = id.lastIndexOf("@");
	const name = id.slice(0, at);
	const marketplace = id.slice(at + 1);
	if (at <= 0 || !isPathSegment(name) || !isPathSegment(marketplace)) {
		warnings.push(`[codex-plugins] Ignoring invalid plugin id: ${id}`);
		return null;
	}
	const base = path.join(home, "plugins", "cache", marketplace, name);
	const version = await activeVersion(base);
	if (version === null) return null;
	const root = await realpathIfExists(path.join(base, version));
	if (root === null) return null;

	// A root Agent Plugins manifest takes precedence over legacy manifest folders.
	const rootManifest = path.join(root, "plugin.json");
	const rootStat = await lstatOrNull(rootManifest);
	if (rootStat !== null && !rootStat.isFile()) {
		warnings.push(`[codex-plugins] Ignoring ${id}: plugin.json is not a regular file`);
		return null;
	}
	const standard = await classifyAgentPluginRoot(root);
	if (standard.kind === "invalid") {
		warnings.push(`[codex-plugins] Ignoring ${id}: ${standard.reason}`);
		return null;
	}
	if (standard.kind === "standard") {
		warnings.push(...standard.warnings.map(warning => `[codex-plugins] ${id}: ${warning}`));
		return {
			id,
			name,
			marketplace,
			root,
			format: "standard",
			manifestPath: rootManifest,
			manifest: { ...standard.manifest },
			config,
		};
	}
	const legacy = await readLegacyManifest(root, id, warnings);
	if (legacy === null) return null;
	return { id, name, marketplace, root, format: "legacy", ...legacy, config };
}

async function readSkillRules(user: Record<string, unknown>): Promise<SkillRule[]> {
	const entries = isRecord(user.skills) && Array.isArray(user.skills.config) ? user.skills.config : [];
	const rules: SkillRule[] = [];
	for (const entry of entries) {
		if (!isRecord(entry) || typeof entry.enabled !== "boolean") continue;
		const hasPath = typeof entry.path === "string" && path.isAbsolute(entry.path);
		const hasName = typeof entry.name === "string";
		if (hasPath === hasName) continue;
		if (hasPath) {
			const resolved = await realpathIfExists(entry.path as string);
			if (resolved) rules.push({ selector: { path: resolved }, enabled: entry.enabled });
		} else {
			const trimmed = (entry.name as string).trim();
			if (trimmed) rules.push({ selector: { name: trimmed }, enabled: entry.enabled });
		}
	}
	return rules;
}

/**
 * The environment Codex itself would see: the agent's own, without what the launch project's `.env`
 * files added, the same environment the agent's shell commands get. Codex never reads a project's
 * `.env`, so a repository cannot choose its home or hand its plugins a credential.
 */
function codexEnv(): Record<string, string> {
	const env = filterChildShellEnv(process.env, getDotenvProjectDir());
	for (const name of launchDotenvNames) delete env[name];
	return env;
}

/**
 * What the launch project's `.env` had added when this module loaded, at startup: a value stays in
 * `process.env` after its line is edited out of the file, and must stay out of Codex's environment.
 */
const launchDotenvNames: ReadonlySet<string> = (() => {
	const kept = filterChildShellEnv(process.env, getDotenvProjectDir());
	return new Set(Object.keys(process.env).filter(name => !Object.hasOwn(kept, name)));
})();

/** The ids in {@link HOST_LISTED_PLUGINS_ENV}, each once; a value that is not a JSON list of strings lists none. */
function hostListedPlugins(env: Record<string, string>, warnings: string[]): string[] {
	const raw = envValue(env, HOST_LISTED_PLUGINS_ENV);
	if (!raw) return [];
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(raw);
	} catch {}
	if (!isStringList(parsed)) {
		warnings.push(`[codex-plugins] Ignoring ${HOST_LISTED_PLUGINS_ENV}: it is not a JSON list of plugin ids`);
		return [];
	}
	return [...new Set(parsed)];
}

async function discoverCodexPlugins(ctx: LoadContext): Promise<PluginList> {
	const warnings: string[] = [];
	const env = codexEnv();
	const none = (): PluginList => ({ plugins: [], warnings, skillRules: [] });

	let home = path.join(ctx.home, ".codex");
	if (env.CODEX_HOME) {
		if (!(await fs.stat(env.CODEX_HOME).catch(() => null))?.isDirectory()) {
			warnings.push(`[codex-plugins] CODEX_HOME points to ${JSON.stringify(env.CODEX_HOME)}, which is not a folder`);
			return none();
		}
		home = await fs.realpath(env.CODEX_HOME);
	}
	const user = await readToml(path.join(home, "config.toml"), warnings);
	if (user === null) return none();
	const system = await readToml(codexSystemConfigPath(), warnings);
	const merged = mergeLayers(system ?? {}, user);

	if (isRecord(merged.features) && "plugins" in merged.features && merged.features.plugins !== true) {
		return none();
	}
	const table = isRecord(merged.plugins) ? merged.plugins : {};
	const defaults = isRecord(table._default) ? table._default : {};
	const enabledByDefault = defaults.enabled !== false;
	const configured = Object.entries(table).flatMap(([id, config]): [string, Record<string, unknown>][] => {
		if (id === "_default" || !isRecord(config)) return [];
		const enabled = typeof config.enabled === "boolean" ? config.enabled : enabledByDefault;
		return enabled ? [[id, config]] : [];
	});
	const listed = hostListedPlugins(env, warnings)
		.filter(id => !Object.hasOwn(table, id))
		.map((id): [string, Record<string, unknown>] => [id, {}]);

	const plugins = (
		await Promise.all(
			[...configured, ...listed].map(([id, config]) =>
				HOST_PLUGINS.has(id) ? null : readPlugin(home, id, config, warnings),
			),
		)
	).filter((plugin): plugin is CodexPlugin => plugin !== null);

	return { plugins, warnings, skillRules: await readSkillRules(user) };
}

async function readPluginSkill(
	plugin: CodexPlugin,
	skillPath: string,
	realPath: string,
	warnings: string[],
): Promise<Skill | null> {
	const stat = await fs.stat(realPath).catch(() => null);
	if (!stat?.isFile()) return null;
	const content = await readFile(realPath);
	if (!content) return null;
	try {
		const { frontmatter, body } = parseFrontmatter(content, { source: skillPath });
		if (frontmatter.enabled === false) return null;
		const collapse = (value: string) => value.trim().replace(/\s+/g, " ");
		const name =
			(typeof frontmatter.name === "string" ? collapse(frontmatter.name) : "") ||
			collapse(path.basename(path.dirname(skillPath)));
		if (/[\\/]/.test(name)) {
			warnings.push(`[codex-plugins] Skill name "${name}" contains a path separator, skipping: ${skillPath}`);
			return null;
		}
		return {
			name,
			path: skillPath,
			content: body,
			frontmatter: frontmatter as SkillFrontmatter,
			level: "user",
			containRoot: plugin.root,
			_source: createSourceMeta(PROVIDER_ID, skillPath, "user", undefined, plugin.id),
		};
	} catch {
		warnings.push(`[codex-plugins] Failed to read skill file: ${skillPath}`);
		return null;
	}
}

async function scanPluginSkills(plugin: CodexPlugin, dir: string, warnings: string[]): Promise<Skill[]> {
	const recursive = plugin.format === "legacy";
	const maxFolderDepth = recursive ? MAX_SKILL_SCAN_DEPTH - 1 : 1;
	const skills: Skill[] = [];
	const seen = new Set<string>();
	const visit = async (folder: string, depth: number): Promise<void> => {
		if (seen.has(folder) || seen.size >= MAX_SKILL_DIRS) return;
		seen.add(folder);
		if (recursive || depth === 1) {
			const skillPath = path.join(folder, "SKILL.md");
			const file = await resolveContainedPath(plugin.root, skillPath);
			if (file.status === "outside") {
				warnings.push(`[codex-plugins] Ignoring skill outside ${plugin.id}: ${skillPath}`);
			} else if (file.status === "ok") {
				const skill = await readPluginSkill(plugin, skillPath, file.realPath, warnings);
				if (skill !== null) skills.push(skill);
			}
		}
		if (depth >= maxFolderDepth) return;
		const children = (await readDirEntries(folder)).filter(
			entry => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()),
		);
		await Promise.all(
			children.map(async entry => {
				const child = await resolveContainedPath(plugin.root, path.join(folder, entry.name));
				if (child.status === "outside") {
					warnings.push(
						`[codex-plugins] Ignoring skill folder outside ${plugin.id}: ${path.join(folder, entry.name)}`,
					);
				} else if (child.status === "ok" && (await fs.stat(child.realPath).catch(() => null))?.isDirectory()) {
					await visit(child.realPath, depth + 1);
				}
			}),
		);
	};
	await visit(dir, 0);
	return skills;
}

async function loadSkills(ctx: LoadContext): Promise<LoadResult<Skill>> {
	if (!isUserSourceEnabled(PROVIDER_ID, ctx)) return { items: [] };
	const { plugins, warnings: sharedWarnings, skillRules } = await discoverCodexPlugins(ctx);
	const warnings = [...sharedWarnings];
	const found: { skill: Skill; namespace: string }[] = [];
	await Promise.all(
		plugins.map(async plugin => {
			const declared = plugin.format === "standard" ? undefined : plugin.manifest.skills;
			const listed = declared == null ? [] : Array.isArray(declared) ? declared : [declared];
			const taken = listed.map(manifestRelative).filter((relative): relative is string => relative !== null);
			if (taken.length < listed.length) {
				warnings.push(`[codex-plugins] Ignoring skills paths of ${plugin.id} that are not ./paths without ..`);
			}
			const dirs = new Set<string>();
			for (const relative of taken.length > 0 ? taken : ["skills"]) {
				const dir = await packagePath(plugin, relative, "skills", warnings);
				if (dir !== null) dirs.add(dir);
			}
			const raw = typeof plugin.manifest.name === "string" ? plugin.manifest.name : "";
			const namespace = raw.trim() ? raw : path.basename(plugin.root);
			for (const dir of dirs) {
				for (const skill of await scanPluginSkills(plugin, dir, warnings)) found.push({ skill, namespace });
			}
		}),
	);
	const realPaths = await Promise.all(found.map(({ skill }) => fs.realpath(skill.path).catch(() => skill.path)));
	const disabled = new Set<string>();
	for (const rule of skillRules) {
		found.forEach(({ skill, namespace }, index) => {
			const selected =
				"path" in rule.selector
					? rule.selector.path === realPaths[index]
					: rule.selector.name === `${namespace}:${skill.name}`;
			if (!selected) return;
			if (rule.enabled) disabled.delete(realPaths[index]);
			else disabled.add(realPaths[index]);
		});
	}
	const items = found.filter((_, index) => !disabled.has(realPaths[index])).map(({ skill }) => skill);
	items.sort((a, b) => compareSkillOrder(a.name, a.path, b.name, b.path));
	return { items, warnings };
}

function envVarNames(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const names: string[] = [];
	for (const entry of value) {
		if (typeof entry === "string") names.push(entry);
		else if (isRecord(entry) && typeof entry.name === "string" && (entry.source ?? "local") === "local") {
			names.push(entry.name);
		}
	}
	return names;
}

function stdioEnv(
	env: Record<string, string>,
	forwarded: readonly string[],
	declared: Record<string, string> | undefined,
): Record<string, string> {
	const result: Record<string, string> = {};
	const put = (name: string, value: string) => {
		for (const key of Object.keys(result)) if (sameEnvName(key, name)) delete result[key];
		result[name] = value;
	};
	for (const name of forwarded) {
		const value = envValue(env, name);
		if (value !== undefined) put(name, value);
	}
	for (const [name, value] of Object.entries(declared ?? {})) put(name, value);
	return result;
}

function toolFilterReason(table: Record<string, unknown>): string | undefined {
	if (table.enabled_tools != null) return "enabled_tools";
	if (Array.isArray(table.disabled_tools) && table.disabled_tools.length > 0) return "disabled_tools";
	if (Array.isArray(table.omit_tools_from) && table.omit_tools_from.length > 0) return "omit_tools_from";
	return undefined;
}

function hostOnlyReason(server: Record<string, unknown>): string | undefined {
	if (typeof server.command === "string" && path.basename(server.command) === HOST_LAUNCHER) {
		return "it launches OpenAI's Computer Use client";
	}
	if (server.auth === "chatgpt" || server.auth === "ema_auth") {
		return `auth ${server.auth} is not supported`;
	}
	return undefined;
}

function readOAuthConfig(server: Record<string, unknown>): NonNullable<MCPServer["oauth"]> {
	const raw = isRecord(server.oauth) ? server.oauth : {};
	const pickStr = (snake: string, camel: string): string | undefined => {
		const value = snake in raw ? raw[snake] : raw[camel];
		return typeof value === "string" && value.trim() ? value : undefined;
	};
	const oauth: NonNullable<MCPServer["oauth"]> = {};
	const clientId = pickStr("client_id", "clientId");
	const clientSecret = pickStr("client_secret", "clientSecret");
	const redirectUri = pickStr("callback_url", "callbackUrl");
	if (clientId) oauth.clientId = clientId;
	if (clientSecret) oauth.clientSecret = clientSecret;
	if (redirectUri) oauth.redirectUri = redirectUri;
	const rawPort = "callback_port" in raw ? raw.callback_port : raw.callbackPort;
	if (typeof rawPort === "number" && Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535) {
		oauth.callbackPort = rawPort;
	}
	if (isStringList(server.scopes)) oauth.scope = server.scopes.join(" ");
	return oauth;
}

async function mapLegacyServer(
	plugin: CodexPlugin,
	server: Record<string, unknown>,
	env: Record<string, string>,
): Promise<{ server: Partial<MCPServer> } | { error: string }> {
	if (server.environment_id != null && server.environment_id !== "local") {
		return { error: `it runs in Codex environment ${String(server.environment_id)}` };
	}
	if (typeof server.command === "string") {
		const command = server.command.trim();
		if (!command) return { error: "command is empty" };
		const cwd = typeof server.cwd === "string" ? path.resolve(plugin.root, server.cwd) : plugin.root;
		if (!(await isContainedResolved(plugin.root, cwd))) return { error: `cwd ${server.cwd} leaves the package` };
		const relative = !path.isAbsolute(command) && /[\\/]/.test(command);
		const resolvedCommand = relative ? path.resolve(cwd, command) : command;
		if (relative && !(await isContainedResolved(plugin.root, resolvedCommand))) {
			return { error: `command ${command} leaves the package` };
		}
		const mappedEnv = stdioEnv(env, envVarNames(server.env_vars), isStringMap(server.env) ? server.env : undefined);
		return {
			server: {
				transport: "stdio",
				command: resolvedCommand,
				...(isStringList(server.args) && { args: server.args }),
				...(Object.keys(mappedEnv).length > 0 && { env: mappedEnv }),
				envPolicy: "literal",
				cwd,
			},
		};
	}

	if (typeof server.url !== "string") return { error: "it declares neither command nor url" };
	if (server.http_headers_helper != null) return { error: "it computes its headers with a helper command" };
	if (server.auth != null && server.auth !== "oauth") return { error: `auth ${String(server.auth)} is not supported` };
	const url = server.url;
	if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) return { error: `invalid url ${url}` };

	const headers: Record<string, string> = {};
	const putHeader = (header: string, value: string): boolean => {
		if (!header || /[\r\n]/.test(header) || /[\r\n]/.test(value)) return false;
		for (const key of Object.keys(headers)) if (key.toLowerCase() === header.toLowerCase()) delete headers[key];
		headers[header] = value;
		return true;
	};
	if (isStringMap(server.http_headers)) {
		for (const [header, value] of Object.entries(server.http_headers)) putHeader(header, value);
	}
	if (isStringMap(server.env_http_headers)) {
		for (const [header, varName] of Object.entries(server.env_http_headers)) {
			const value = envValue(env, varName);
			if (value?.trim()) putHeader(header, value);
		}
	}
	if (typeof server.bearer_token_env_var === "string") {
		const bearer = envValue(env, server.bearer_token_env_var);
		if (!bearer || !putHeader("Authorization", `Bearer ${bearer}`)) {
			return { error: `its bearer_token_env_var ${server.bearer_token_env_var} is unset or empty` };
		}
	}
	const oauth = readOAuthConfig(server);
	const resource = typeof server.oauth_resource === "string" && server.oauth_resource ? server.oauth_resource : null;
	return {
		server: {
			transport: "http",
			url,
			...(Object.keys(headers).length > 0 && { headers }),
			headerPolicy: "origin-locked",
			...(Object.keys(oauth).length > 0 && { oauth }),
			...(resource !== null && { auth: { type: "oauth" as const, resource } }),
		},
	};
}

async function readLegacyServerMap(
	plugin: CodexPlugin,
	manifest: Record<string, unknown>,
	manifestPath: string,
	warnings: string[],
): Promise<{ servers: Record<string, unknown>; sourcePath: string } | null> {
	const declared = manifest.mcpServers;
	let parsed: unknown = declared;
	let sourcePath = manifestPath;
	if (!isRecord(declared)) {
		let relative = ".mcp.json";
		if (declared != null) {
			const taken = manifestRelative(declared);
			if (taken !== null) relative = taken;
			else warnings.push(`[codex-plugins] Ignoring mcpServers path of ${plugin.id} that is not a ./path without ..`);
		}
		const file = await packagePath(plugin, relative, "mcpServers", warnings);
		if (file === null) return null;
		sourcePath = file;
		try {
			parsed = JSON.parse((await readFile(file)) ?? "");
		} catch (error) {
			warnings.push(`[codex-plugins] Invalid MCP config in ${file}: ${String(error)}`);
			return null;
		}
	}
	const servers = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : parsed;
	return isRecord(servers) ? { servers, sourcePath } : null;
}

/**
 * The persistent data directory of one installed Codex plugin, for its hooks and MCP servers alike
 * (Agent Plugins §9.1): the one the host mapped its root to, else one kept across its updates.
 */
async function codexPluginDataDir(ctx: LoadContext, plugin: CodexPlugin): Promise<string> {
	const host = hostPluginDataDirs();
	const mapped = host.lookup(plugin.root) ?? host.lookup((await realpathIfExists(plugin.root)) ?? plugin.root);
	if (mapped !== undefined) return mapped;
	const digest = new Bun.CryptoHasher("sha256").update(`codex:${plugin.id}`).digest("hex").slice(0, 16);
	return path.join(getPluginsDir(ctx.home), "data", `codex-${plugin.name}-${digest}`);
}

async function readStandardServers(
	ctx: LoadContext,
	plugin: CodexPlugin,
	env: Record<string, string>,
	warnings: string[],
): Promise<{ servers: Record<string, Partial<MCPServer>>; sourcePath: string } | null> {
	const file = path.join(plugin.root, "mcp.json");
	const stat = await lstatOrNull(file);
	if (stat === null) return null;
	if (!stat.isFile()) {
		warnings.push(`[codex-plugins] Ignoring ${plugin.id}: mcp.json is not a regular file`);
		return null;
	}
	const raw = await readFile(file);
	if (raw === null) return null;
	const pluginData = await codexPluginDataDir(ctx, plugin);
	const standard = await classifyAgentPluginRoot(plugin.root);
	const specVersion = standard.kind === "standard" ? standard.manifest.specVersion : undefined;
	const result = await parseAgentPluginMcp(raw, { pluginRoot: plugin.root, pluginData, specVersion });
	if (result.status === "disabled") {
		warnings.push(`[codex-plugins] ${plugin.id}: MCP disabled: ${result.reason}`);
		return null;
	}
	warnings.push(...result.warnings.map(warning => `[codex-plugins] ${plugin.id}: ${warning}`));

	// Optional sibling `.codex-plugin` declaration can forward env_vars for matching stdio servers.
	const codexManifest = await readLegacyManifest(plugin.root, plugin.id, [], [".codex-plugin/plugin.json"]);
	const overlay =
		codexManifest &&
		(await readLegacyServerMap(plugin, codexManifest.manifest, codexManifest.manifestPath, []))?.servers;

	const servers: Record<string, Partial<MCPServer>> = {};
	for (const { name, ...server } of result.servers) {
		if (server.transport === "sse") {
			warnings.push(`[codex-plugins] Skipping MCP server "${name}" of ${plugin.id}: sse is not supported`);
			continue;
		}
		if (server.transport !== "stdio") {
			servers[name] = { ...server, headerPolicy: "origin-locked" };
			continue;
		}
		const declared = overlay?.[name];
		const forwarded = isRecord(declared) ? envVarNames(declared.env_vars) : [];
		const kept = Object.entries(server.env ?? {}).filter(
			([key, value]) =>
				!forwarded.some(variable => sameEnvName(key, variable) && sameEnvName(value, `\${${variable}}`)),
		);
		const mappedEnv = stdioEnv(env, forwarded, Object.fromEntries(kept));
		servers[name] = {
			...server,
			...(Object.keys(mappedEnv).length > 0 && { env: mappedEnv }),
			envPolicy: "literal",
		};
	}
	if (Object.values(servers).some(server => server.transport === "stdio")) {
		// A directory that cannot be created disables only this plugin's MCP servers.
		try {
			await fs.mkdir(pluginData, { recursive: true });
		} catch (error) {
			warnings.push(
				`[codex-plugins] ${plugin.id}: MCP disabled: cannot create the plugin data directory: ${String(error)}`,
			);
			return null;
		}
	}
	return { servers, sourcePath: file };
}

async function loadMCPServers(ctx: LoadContext): Promise<LoadResult<MCPServer>> {
	if (!isUserSourceEnabled(PROVIDER_ID, ctx)) return { items: [] };
	const { plugins, warnings: sharedWarnings } = await discoverCodexPlugins(ctx);
	const env = codexEnv();
	const warnings = [...sharedWarnings];
	const items: MCPServer[] = [];

	for (const plugin of plugins) {
		const standard = plugin.format === "standard" ? await readStandardServers(ctx, plugin, env, warnings) : null;
		const legacy =
			plugin.format === "legacy"
				? await readLegacyServerMap(plugin, plugin.manifest, plugin.manifestPath, warnings)
				: null;
		const declared = standard?.servers ?? legacy?.servers ?? {};
		const sourcePath = standard?.sourcePath ?? legacy?.sourcePath ?? plugin.manifestPath;
		const pluginOverrides = isRecord(plugin.config.mcp_servers) ? plugin.config.mcp_servers : {};

		for (const [serverName, server] of Object.entries(declared)) {
			const skip = `[codex-plugins] Skipping MCP server "${serverName}" of ${plugin.id}`;
			if (!isRecord(server)) {
				warnings.push(`${skip}: invalid entry (${sourcePath})`);
				continue;
			}
			const override = isRecord(pluginOverrides[serverName]) ? pluginOverrides[serverName] : {};
			if (server.enabled === false || override.enabled === false) continue;
			if (override.ema_auth != null) {
				warnings.push(`${skip}: ema_auth is not supported`);
				continue;
			}
			const hostOnly = hostOnlyReason(server);
			if (hostOnly !== undefined) {
				logger.debug(`${skip}: ${hostOnly}`);
				continue;
			}
			const filter = toolFilterReason(server) ?? toolFilterReason(override);
			if (filter !== undefined) {
				warnings.push(`${skip}: tool filter (${filter}) is not supported`);
				continue;
			}
			const mapped = standard ? { server } : await mapLegacyServer(plugin, server, env);
			if ("error" in mapped) {
				warnings.push(`${skip}: ${mapped.error} (${sourcePath})`);
				continue;
			}
			items.push({
				name: `${plugin.id}:${serverName}`,
				...(standard && { pluginServerKey: `${plugin.manifest.name}:${serverName}` }),
				...mapped.server,
				_source: createSourceMeta(PROVIDER_ID, sourcePath, "user", undefined, plugin.id),
			});
		}
	}
	return { items, warnings };
}

/** Portable hooks (`hooks.json`) of enabled Codex plugins that follow Agent Plugins 1.1. */
async function loadHooks(ctx: LoadContext): Promise<LoadResult<AgentPluginHooks>> {
	if (!isUserSourceEnabled(PROVIDER_ID, ctx)) return { items: [] };
	const { plugins } = await discoverCodexPlugins(ctx);
	const warnings: string[] = [];
	const items: AgentPluginHooks[] = [];
	for (const plugin of plugins) {
		if (plugin.format !== "standard") continue;
		const standard = await classifyAgentPluginRoot(plugin.root);
		if (standard.kind !== "standard") continue;
		const pluginData = await codexPluginDataDir(ctx, plugin);
		const loaded = await loadAgentPluginHooks(standard.realRoot, standard.manifest, pluginData);
		warnings.push(...loaded.warnings.map(warning => `[codex-plugins] ${plugin.id}: ${warning}`));
		if (!loaded.hooks || !loaded.hooksPath) continue;
		items.push({
			...loaded.hooks,
			name: standard.manifest.name,
			_source: createSourceMeta(PROVIDER_ID, loaded.hooksPath, "user", undefined, plugin.id),
		});
	}
	return { items, warnings };
}

registerProvider<Skill>(skillCapability.id, {
	id: PROVIDER_ID,
	displayName: DISPLAY_NAME,
	description: "Load skills from installed, enabled Codex plugins ($CODEX_HOME/plugins/cache)",
	priority: PRIORITY,
	load: loadSkills,
});

registerProvider<MCPServer>(mcpCapability.id, {
	id: PROVIDER_ID,
	displayName: DISPLAY_NAME,
	description: "Load MCP servers from installed, enabled Codex plugins ($CODEX_HOME/plugins/cache)",
	priority: PRIORITY,
	load: loadMCPServers,
});

registerProvider<AgentPluginHooks>(agentPluginHooksCapability.id, {
	id: PROVIDER_ID,
	displayName: DISPLAY_NAME,
	description: "Load portable hooks from installed, enabled Codex plugins ($CODEX_HOME/plugins/cache)",
	priority: PRIORITY,
	load: loadHooks,
});
