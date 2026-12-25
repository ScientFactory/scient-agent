/**
 * Agent Plugins portable hooks capability: the `hooks.json` handlers of each enabled plugin
 * (spec §7.3). Providers load them from the plugin roots they own; a session runs them through
 * its extension runner.
 */
import type { PortableHookPlugin } from "../discovery/agent-plugin-hooks-format";
import { defineCapability } from ".";
import type { SourceMeta } from "./types";

/** One plugin's portable hooks. */
export interface AgentPluginHooks extends PortableHookPlugin {
	_source: SourceMeta;
}

export const agentPluginHooksCapability = defineCapability<AgentPluginHooks>({
	id: "agent-plugin-hooks",
	displayName: "Plugin Hooks",
	description: "Portable hooks from Agent Plugins packages (hooks.json)",
	// One install per plugin: the highest-priority source wins a name two sources share.
	key: hooks => hooks.name,
	validate: hooks => {
		if (!hooks.name) return "Missing name";
		if (!hooks.root) return "Missing plugin root";
		return undefined;
	},
});
