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
 * switches to later is its own. The hooks travel with the prepared extensions every spawn path already
 * forwards. A worker thread receives only plain data, so it runs the forwarded plugin definitions and
 * reports the root id it was given. An isolated run rediscovers extensions in its worktree, but its
 * hooks stay those of its parent.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { hostEnvValue } from "@oh-my-pi/pi-utils/scient/host-env";
import { type AgentPluginHooks, agentPluginHooksCapability } from "../capability/agent-plugin-hooks";
import { loadCapability } from "../capability/index";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { Settings } from "../config/settings";
import { loadHostMappedHooks } from "../discovery/agent-plugins";
import type { PreparedExtension } from "../extensibility/extensions/types";
import { PortableHooks } from "../extensibility/portable-hooks";
import { cfgExtensions } from "../extensibility/settings";

/**
 * Host switch: `SCIENT_AGENT_DISABLE_PLUGIN_HOOKS=1` runs the session and its subagents without
 * portable plugin hooks (skills and MCP servers still load). Meant for a host's background and
 * helper sessions; it is never on by default. `--no-extensions` turns hooks off as well.
 */
export const DISABLE_PLUGIN_HOOKS_ENV = "SCIENT_AGENT_DISABLE_PLUGIN_HOOKS";

/** Source id of the prepared-extension entry that carries a tree's hooks to its subagents. */
export const PLUGIN_HOOKS_SOURCE_ID = "<agent-plugin-hooks>";

/** The hooks a carrier stands for in this thread. */
const carriedHooks = new WeakMap<PreparedExtension, PortableHooks>();

/** The entry that hands `hooks` to the session's subagents. */
function carry(hooks: PortableHooks): SessionPluginHooks {
	const carrier: PreparedExtension = {
		path: PLUGIN_HOOKS_SOURCE_ID,
		resolvedPath: PLUGIN_HOOKS_SOURCE_ID,
		factory: null,
		error: null,
		pluginHooks: hooks.plugins,
	};
	carriedHooks.set(carrier, hooks);
	return { hooks, carrier };
}

/**
 * Whether the host turned portable plugin hooks off for this process. A project must not switch off
 * the user's deny hooks through its `.env`.
 */
function pluginHooksDisabledByHost(): boolean {
	const value = hostEnvValue(DISABLE_PLUGIN_HOOKS_ENV)?.trim().toLowerCase();
	return value !== undefined && value !== "" && value !== "0" && value !== "false";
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
 * environment as if the project had no files and no `.env`; then what the project adds.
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
	for (const item of [...mapped.items, ...own.items, ...merged.items]) {
		if (plugins.has(item.name)) continue;
		if (Object.values(item.handlers).some(list => (list?.length ?? 0) > 0)) plugins.set(item.name, item);
	}
	return [...plugins.values()];
}

export interface SessionPluginHooksOptions extends PluginHookSources {
	/** A subagent reports its tree's root session; one given its parent's extensions also runs its hooks. */
	isSubagent: boolean;
	/** The session was started without extension discovery (`--no-extensions`) or restricted by its host. */
	discoveryDisabled: boolean;
	/** Prepared extensions the spawning session forwarded; absent when the session discovers its own. */
	inherited?: readonly PreparedExtension[];
	/** The spawning session's hooks ({@link spawnerPluginHooks}), for a subagent that rediscovers its extensions. */
	spawnerHooks?: PreparedExtension | null;
	/** The main session a subagent's tree belongs to. */
	rootSessionId?: string;
}

export interface SessionPluginHooks {
	hooks: PortableHooks;
	/** Entry to forward to this session's subagents. */
	carrier: PreparedExtension;
}

/** The hooks entry among the extensions a session forwards; `null` when that session runs no hooks. */
export function spawnerPluginHooks(prepared: readonly PreparedExtension[] | undefined): PreparedExtension | null {
	return prepared?.find(entry => entry.resolvedPath === PLUGIN_HOOKS_SOURCE_ID) ?? null;
}

/** Whether the spawning session said which hooks this subagent runs, if any. */
const spawnedWithHooks = ({ isSubagent, spawnerHooks, inherited }: SessionPluginHooksOptions) =>
	isSubagent && (spawnerHooks !== undefined || inherited !== undefined);

/** The hooks a new session runs, or `undefined` when it runs none. */
export async function resolveSessionPluginHooks(
	options: SessionPluginHooksOptions,
): Promise<SessionPluginHooks | undefined> {
	// A subagent runs the hooks its spawning session runs, and none when that session runs none: every
	// switch was decided there, and a worker thread may resolve the project's `.env` differently.
	if (spawnedWithHooks(options)) {
		const carrier = options.spawnerHooks ?? spawnerPluginHooks(options.inherited);
		if (!carrier) return undefined;
		const spawner = carriedHooks.get(carrier);
		if (spawner) return carry(spawner.forSpawned());
		// A worker receives a structured clone. Its own discovery cache lacks the parent's injected roots.
		if (!carrier.pluginHooks) return undefined;
		const hooks = new PortableHooks(carrier.pluginHooks);
		const { rootSessionId } = options;
		if (rootSessionId !== undefined) hooks.bindRootSession(() => rootSessionId);
		return carry(hooks);
	}
	// A root session, or a subagent an SDK host created without saying what its spawning session runs.
	if (options.discoveryDisabled || pluginHooksDisabledByHost()) return undefined;
	const plugins = await loadHookPlugins(options);
	if (plugins.length === 0) return undefined;
	const hooks = new PortableHooks(plugins);
	const { rootSessionId } = options;
	if (options.isSubagent && rootSessionId !== undefined) hooks.bindRootSession(() => rootSessionId);
	return carry(hooks);
}

/**
 * Re-reads a session's hooks after its project or extension settings changed, as its extension modules
 * are, for it and the subagents it spawns from then on. A subagent keeps those it was spawned with.
 * Returns the hooks the session runs from now on.
 */
export async function reloadSessionPluginHooks(
	current: SessionPluginHooks | undefined,
	options: SessionPluginHooksOptions,
): Promise<SessionPluginHooks | undefined> {
	if (spawnedWithHooks(options)) return current;
	if (!current) return await resolveSessionPluginHooks(options);
	if (options.discoveryDisabled) return current;
	const plugins = await loadHookPlugins(options);
	current.hooks.replacePlugins(plugins);
	current.carrier.pluginHooks = plugins;
	return current;
}
