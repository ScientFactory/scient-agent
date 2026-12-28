/**
 * Which portable plugin hooks a session runs, and how its subagents inherit them.
 *
 * A root session loads the hooks of every enabled Agent Plugin (agent-plugins roots, `--plugin-dir`,
 * opted-in Codex plugins, packages the host maps) unless the host turned them off. A project's own
 * plugins count too, on the terms its extension modules get: they load without a prompt wherever
 * extension discovery runs, follow the session's project, and never where discovery is off. What a
 * project adds never replaces, hides or switches off a hook the user or the host set up.
 *
 * Its subagents run the hooks it runs when it spawns them and report its session id; what either
 * switches to later is its own. Every spawn path hands them on as `pluginHooks`: the hooks, or `null`
 * for a session that runs none, so a switch decided for the parent is never decided again for the child.
 * Absent, nobody decided (an SDK host spawned the child itself) and the child looks for its own.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { hostEnvValue, unsureEnvNames } from "@oh-my-pi/pi-utils/scient/host-env";
import { type AgentPluginHooks, agentPluginHooksCapability } from "../capability/agent-plugin-hooks";
import { loadCapability } from "../capability/index";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { Settings } from "../config/settings";
import { loadHostMappedHooks } from "../discovery/agent-plugins";
import { formatPortableHookContext, formatPortablePromptDenial, PortableHooks } from "../extensibility/portable-hooks";
import { PluginHookPromptDeniedError } from "../extensibility/portable-hooks/prompt-denied";
import { cfgExtensions } from "../extensibility/settings";
import { hostPluginDataDirs } from "./plugin-data-dirs";
import { withJudgmentContext } from "./submissions";

/**
 * Host switch: `SCIENT_AGENT_DISABLE_PLUGIN_HOOKS=1` runs the session and its subagents without
 * portable plugin hooks (skills and MCP servers still load). Meant for a host's background and
 * helper sessions; it is never on by default. `--no-extensions` turns hooks off as well.
 */
export const DISABLE_PLUGIN_HOOKS_ENV = "SCIENT_AGENT_DISABLE_PLUGIN_HOOKS";

/**
 * Whether the host turned portable plugin hooks off for this process. A project must not switch off
 * the user's deny hooks through its `.env`.
 */
function pluginHooksDisabledByHost(): boolean {
	const value = hostEnvValue(DISABLE_PLUGIN_HOOKS_ENV)?.trim().toLowerCase();
	return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

let reportedUnsureEnv = false;

/** Says once that hooks stay on though the system did not tell whose some of the environment is. */
function reportUnsureEnv(): void {
	const names = unsureEnvNames();
	if (names.length === 0 || reportedUnsureEnv) return;
	reportedUnsureEnv = true;
	logger.warn(
		"Plugin hooks: could not read the environment this agent was started with, and the project's .env repeats some of its variables. Mapped plugins stay on, and a switch that turns hooks off is ignored.",
		{ names },
	);
}

/** Where a session's plugins come from. */
export interface PluginHookSources {
	cwd: string;
	/** The session's settings and extension roots; without them, discovery reads the persisted config. */
	settings?: Settings;
	extensionRoots?: EffectiveExtensionRoots;
}

/**
 * The enabled plugins with hooks, one per name. Packages the host mapped come first, loaded for being
 * mapped alone. Then what the user set up, found with the user's own settings, directories and
 * environment as if the project had no files and no `.env`; then what the project adds. A mapping that
 * may be the project's comes after the user's own.
 */
async function loadHookPlugins({ cwd, settings, extensionRoots }: PluginHookSources): Promise<AgentPluginHooks[]> {
	const userSettings = await settings?.hostAuthority();
	const userRoots: EffectiveExtensionRoots | undefined = userSettings &&
		extensionRoots && {
			...extensionRoots,
			configured: cfgExtensions.get(userSettings),
			configuredLevel: "user",
		};
	const { id } = agentPluginHooksCapability;
	reportUnsureEnv();
	const [mapped, own, merged] = await Promise.all([
		loadHostMappedHooks(),
		loadCapability<AgentPluginHooks>(id, {
			cwd,
			withoutProject: true,
			settings: userSettings,
			extensionRoots: userRoots,
		}),
		loadCapability<AgentPluginHooks>(id, { cwd, settings, extensionRoots }),
	]);
	const warnings = new Set([...own.warnings, ...merged.warnings]);
	for (const warning of mapped.warnings ?? []) {
		// The provider reports a mapped root too, unless a switch turned it off.
		if (![...warnings].some(known => known.endsWith(warning))) warnings.add(warning);
	}
	for (const warning of warnings) logger.warn("Plugin hooks", { warning });
	const plugins = new Map<string, AgentPluginHooks>();
	const protectedItems = hostPluginDataDirs().certain
		? [...mapped.items, ...own.items]
		: [...own.items, ...mapped.items];
	for (const item of [...protectedItems, ...merged.items]) {
		if (plugins.has(item.name)) continue;
		if (Object.values(item.handlers).some(list => (list?.length ?? 0) > 0)) plugins.set(item.name, item);
	}
	return [...plugins.values()];
}

export interface SessionPluginHooksOptions extends PluginHookSources {
	/** The session was started without extension discovery (`--no-extensions`) or restricted by its host. */
	discoveryDisabled: boolean;
	/** The hooks of the session that spawned this one, `null` when that runs none; absent when nobody said. */
	inherited?: PortableHooks | null;
	/** The main session a subagent's tree belongs to; a root session binds its own id. */
	rootSessionId?: string;
}

/** The hooks a new session runs, or `undefined` when it runs none. */
export async function resolveSessionPluginHooks(
	options: SessionPluginHooksOptions,
): Promise<PortableHooks | undefined> {
	if (options.inherited !== undefined) return options.inherited?.forSpawned();
	if (options.discoveryDisabled || pluginHooksDisabledByHost()) return undefined;
	const plugins = await loadHookPlugins(options);
	if (plugins.length === 0) return undefined;
	const hooks = new PortableHooks(plugins);
	const { rootSessionId } = options;
	if (rootSessionId !== undefined) hooks.bindRootSession(() => rootSessionId);
	return hooks;
}

/**
 * Re-reads a session's hooks after its project or extension settings changed, as its extension modules
 * are, for it and the subagents it spawns from then on. A subagent keeps those it was spawned with.
 * Returns the hooks the session runs from now on.
 */
export async function reloadSessionPluginHooks(
	current: PortableHooks | undefined,
	options: SessionPluginHooksOptions,
): Promise<PortableHooks | undefined> {
	if (options.inherited !== undefined) return current;
	if (!current) return await resolveSessionPluginHooks(options);
	if (!options.discoveryDisabled) current.replacePlugins(await loadHookPlugins(options));
	return current;
}

/** The hooks of a subcommand that works without a session of its own (`cleanse`, `commit`), found as a session's are. */
export function resolveCommandPluginHooks(options: {
	cwd: string;
	settings: Settings;
	sessionId: string;
}): Promise<PortableHooks | undefined> {
	const { cwd, settings, sessionId } = options;
	const extensionRoots: EffectiveExtensionRoots = {
		explicit: [],
		mode: "merge",
		configured: cfgExtensions.get(settings),
		configuredLevel: settings.extensionsSourceLevel(),
	};
	return resolveSessionPluginHooks({
		cwd,
		settings,
		extensionRoots,
		discoveryDisabled: false,
		rootSessionId: sessionId,
	});
}

/**
 * Has `hooks` judge what the user typed for such a subcommand; returns it with the context they added.
 * @throws {PluginHookPromptDeniedError} when a hook refuses it.
 */
export async function judgeCommandText(
	hooks: PortableHooks | undefined,
	text: string,
	scope: { cwd: string; sessionId: string; signal?: AbortSignal },
): Promise<string> {
	if (!hooks?.handles("UserPromptSubmit")) return text;
	const { denials, contexts } = await hooks.userPromptSubmit(text, scope);
	// Cancelled hooks answer nothing, which is no approval.
	scope.signal?.throwIfAborted();
	if (denials.length > 0) throw new PluginHookPromptDeniedError(formatPortablePromptDenial(denials));
	const context = contexts.length > 0 ? formatPortableHookContext("UserPromptSubmit", contexts) : undefined;
	return withJudgmentContext(text, { text, context });
}
