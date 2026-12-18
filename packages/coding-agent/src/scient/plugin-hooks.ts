/**
 * Which portable plugin hooks a session runs, and how its subagents inherit them.
 *
 * A root session loads the hooks of every enabled Agent Plugin (agent-plugins roots, `--plugin-dir`,
 * opted-in Codex plugins) unless the host turned them off. Its subagents share the same
 * {@link PortableHooks}, so every event reports the root session's id; the engine travels with the
 * prepared extensions every spawn path already forwards. A subagent that cannot share the object (a
 * worker thread receives only plain data; an isolated worktree run discovers its own extensions)
 * uses the forwarded plugin definitions or discovers its own and reports the root id it was given.
 */
import { filterChildShellEnv, logger } from "@oh-my-pi/pi-utils";
import { getDotenvProjectDir } from "@oh-my-pi/pi-utils/dotenv-pin";
import { type AgentPluginHooks, agentPluginHooksCapability } from "../capability/agent-plugin-hooks";
import { loadCapability } from "../capability/index";
import type { PreparedExtension } from "../extensibility/extensions/types";
import { PortableHooks } from "../extensibility/portable-hooks";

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

async function loadPluginHooks(cwd: string): Promise<PortableHooks | undefined> {
	const result = await loadCapability<AgentPluginHooks>(agentPluginHooksCapability.id, { cwd });
	for (const warning of result.warnings ?? []) logger.warn("Plugin hooks", { warning });
	const plugins = result.items.filter(item => Object.values(item.handlers).some(list => (list?.length ?? 0) > 0));
	return plugins.length > 0 ? new PortableHooks(plugins) : undefined;
}

export interface SessionPluginHooksOptions {
	cwd: string;
	/** A subagent reports its tree's root session; one given its parent's extensions also shares its hooks. */
	isSubagent: boolean;
	/** The session was started without extension discovery (`--no-extensions`) or restricted by its host. */
	discoveryDisabled: boolean;
	/** Prepared extensions the spawning session forwarded; absent when the session discovers its own. */
	inherited?: readonly PreparedExtension[];
	/** The main session a subagent's tree belongs to. */
	rootSessionId?: string;
}

export interface SessionPluginHooks {
	hooks: PortableHooks;
	/** Entry to forward to this session's subagents. */
	carrier: PreparedExtension;
}

/** The hooks a new session runs, or `undefined` when it runs none. */
export async function resolveSessionPluginHooks(
	options: SessionPluginHooksOptions,
): Promise<SessionPluginHooks | undefined> {
	if (pluginHooksDisabledByHost()) return undefined;
	// A subagent handed its parent's extensions runs the hooks its parent forwarded, and none otherwise.
	if (options.isSubagent && options.inherited !== undefined) {
		const carrier = options.inherited.find(prepared => prepared.resolvedPath === PLUGIN_HOOKS_SOURCE_ID);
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
	// A root session, or a subagent that discovers its own extensions (an isolated worktree run).
	if (options.discoveryDisabled) return undefined;
	const carrier: PreparedExtension = {
		path: PLUGIN_HOOKS_SOURCE_ID,
		resolvedPath: PLUGIN_HOOKS_SOURCE_ID,
		factory: null,
		error: null,
	};
	return await loadSessionPluginHooks(options.cwd, carrier, options.isSubagent ? options.rootSessionId : undefined);
}

async function loadSessionPluginHooks(
	cwd: string,
	carrier: PreparedExtension,
	rootSessionId: string | undefined,
): Promise<SessionPluginHooks | undefined> {
	const hooks = await loadPluginHooks(cwd);
	if (!hooks) return undefined;
	if (rootSessionId !== undefined) hooks.bindRootSession(() => rootSessionId);
	carrier.pluginHooks = hooks.plugins;
	sharedHooks.set(carrier, hooks);
	return { hooks, carrier };
}
