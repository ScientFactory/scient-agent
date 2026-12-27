/**
 * Which portable plugin hooks a session runs, and how its subagents inherit them.
 *
 * A root session loads the hooks of every enabled Agent Plugin (agent-plugins roots, `--plugin-dir`,
 * opted-in Codex plugins, packages the host maps) unless the host turned them off. A project's own
 * plugins count too, on the terms its extension modules get: they load without a prompt wherever
 * extension discovery runs, follow the session's project, and never where discovery is off. What a
 * project adds never replaces, hides or switches off a hook the user or the host set up.
 *
 * Its subagents share the same {@link PortableHooks}, so every event reports the root session's id;
 * the engine travels with the prepared extensions every spawn path already forwards. A worker thread
 * receives only plain data, so it runs the forwarded plugin definitions and reports the root id it
 * was given. An isolated run rediscovers extensions in its worktree, but its hooks stay its parent's.
 */
import { filterChildShellEnv, logger } from "@oh-my-pi/pi-utils";
import { getDotenvProjectDir } from "@oh-my-pi/pi-utils/dotenv-pin";
import { type AgentPluginHooks, agentPluginHooksCapability } from "../capability/agent-plugin-hooks";
import { loadCapability } from "../capability/index";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { Settings } from "../config/settings";
import { realpathIfExists } from "../discovery/contained-path";
import type { PreparedExtension } from "../extensibility/extensions/types";
import { PortableHooks } from "../extensibility/portable-hooks";
import { cfgExtensions } from "../extensibility/settings";
import { hostPluginDataDirs } from "./plugin-data-dirs";

/**
 * Host switch: `SCIENT_AGENT_DISABLE_PLUGIN_HOOKS=1` runs the session and its subagents without
 * portable plugin hooks (skills and MCP servers still load). Meant for a host's background and
 * helper sessions; it is never on by default. `--no-extensions` turns hooks off as well.
 */
export const DISABLE_PLUGIN_HOOKS_ENV = "SCIENT_AGENT_DISABLE_PLUGIN_HOOKS";

/** Source id of the prepared-extension entry that carries a tree's hooks to its subagents. */
export const PLUGIN_HOOKS_SOURCE_ID = "<agent-plugin-hooks>";

const sharedHooks = new WeakMap<PreparedExtension, PortableHooks>();

/**
 * Whether the host turned portable plugin hooks off for this process. The runtime loads the launch
 * folder's `.env` into `process.env`; a project must not switch off the user's deny hooks that way.
 */
function pluginHooksDisabledByHost(): boolean {
	const env = filterChildShellEnv(process.env, getDotenvProjectDir());
	const value = env[DISABLE_PLUGIN_HOOKS_ENV]?.trim().toLowerCase();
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
 * The enabled plugins with hooks, one per name. Packages the host mapped come first, then what the
 * user set up, found as if the project had no files, then what the project adds.
 */
async function loadHookPlugins({ cwd, settings, extensionRoots }: PluginHookSources): Promise<AgentPluginHooks[]> {
	const userRoots: EffectiveExtensionRoots | undefined = settings &&
		extensionRoots && {
			...extensionRoots,
			configured: cfgExtensions.get(settings.grantAuthority()),
			configuredLevel: "user",
		};
	const { id } = agentPluginHooksCapability;
	const [own, merged] = await Promise.all([
		loadCapability<AgentPluginHooks>(id, { cwd, withoutProject: true, extensionRoots: userRoots }),
		loadCapability<AgentPluginHooks>(id, { cwd, extensionRoots }),
	]);
	for (const warning of new Set([...own.warnings, ...merged.warnings])) logger.warn("Plugin hooks", { warning });
	const host = hostPluginDataDirs();
	const hostRoots = await Promise.all(host.roots.map(async root => (await realpathIfExists(root)) ?? root));
	const mapped = own.all.filter(item => hostRoots.some(root => host.sameRoot(root, item.root)));
	const plugins = new Map<string, AgentPluginHooks>();
	for (const item of [...mapped, ...own.items, ...merged.items]) {
		if (plugins.has(item.name)) continue;
		if (Object.values(item.handlers).some(list => (list?.length ?? 0) > 0)) plugins.set(item.name, item);
	}
	return [...plugins.values()];
}

export interface SessionPluginHooksOptions extends PluginHookSources {
	/** A subagent reports its tree's root session; one given its parent's extensions also shares its hooks. */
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

/** The hooks a new session runs, or `undefined` when it runs none. */
export async function resolveSessionPluginHooks(
	options: SessionPluginHooksOptions,
): Promise<SessionPluginHooks | undefined> {
	// A subagent runs the hooks its spawning session runs, and none when that session runs none: every
	// switch was decided there, and a worker thread may resolve the project's `.env` differently.
	if (options.isSubagent && (options.spawnerHooks !== undefined || options.inherited !== undefined)) {
		const carrier = options.spawnerHooks ?? spawnerPluginHooks(options.inherited);
		if (!carrier) return undefined;
		const shared = sharedHooks.get(carrier);
		if (shared) return { hooks: shared, carrier };
		// A worker receives a structured clone. Its own discovery cache lacks the parent's injected roots.
		if (!carrier.pluginHooks) return undefined;
		const hooks = new PortableHooks(carrier.pluginHooks);
		const { rootSessionId } = options;
		if (rootSessionId !== undefined) hooks.bindRootSession(() => rootSessionId);
		sharedHooks.set(carrier, hooks);
		return { hooks, carrier };
	}
	// A root session, or a subagent an SDK host created without saying what its spawning session runs.
	if (options.discoveryDisabled || pluginHooksDisabledByHost()) return undefined;
	const carrier: PreparedExtension = {
		path: PLUGIN_HOOKS_SOURCE_ID,
		resolvedPath: PLUGIN_HOOKS_SOURCE_ID,
		factory: null,
		error: null,
	};
	const plugins = await loadHookPlugins(options);
	if (plugins.length === 0) return undefined;
	const hooks = new PortableHooks(plugins);
	const { rootSessionId } = options;
	if (options.isSubagent && rootSessionId !== undefined) hooks.bindRootSession(() => rootSessionId);
	carrier.pluginHooks = plugins;
	sharedHooks.set(carrier, hooks);
	return { hooks, carrier };
}

/**
 * Re-reads a root session's hooks after its project or extension settings changed, as its extension
 * modules are. The session and the subagents sharing its engine switch together; returns the hooks it
 * runs from now on.
 */
export async function reloadSessionPluginHooks(
	current: SessionPluginHooks | undefined,
	options: SessionPluginHooksOptions,
): Promise<SessionPluginHooks | undefined> {
	if (!current) return await resolveSessionPluginHooks(options);
	if (options.discoveryDisabled) return current;
	const plugins = await loadHookPlugins(options);
	current.hooks.replacePlugins(plugins);
	current.carrier.pluginHooks = plugins;
	return current;
}
