import { $env } from "@oh-my-pi/pi-utils";
import { hostEnvValue } from "@oh-my-pi/pi-utils/scient/host-env";
import { isProviderEnabled, loadSettings } from "../capability";
import type { LoadContext } from "../capability/types";
import { cfgEnabledProviders } from "../config/model-settings";

/** Foreign plugin registries that load only on opt-in; `--runtime-info` reports them as `enableSources`. */
export type PluginSource = "claude-plugins" | "codex-plugins";

/**
 * Whether an opt-in plugin source loads. It is opted in by the `enabledProviders` setting
 * or by the host's `SCIENT_AGENT_ENABLE_SOURCES` (ids separated by commas or whitespace),
 * which is added for discovery only and never written to settings. `*` and `all` opt in
 * every source, `claude` opts in `claude-plugins`, and `disabledProviders` wins. A load
 * that names the source, or includes disabled items, always sees it.
 */
export function isUserSourceEnabled(source: PluginSource, ctx?: LoadContext): boolean {
	if (!isProviderEnabled(source, ctx)) return false;
	if (ctx?.explicitProviders?.has(source) || ctx?.includeOptOutUserSources) return true;
	const settings = loadSettings(ctx);
	const listed = ctx?.withoutProject ? hostEnvValue("SCIENT_AGENT_ENABLE_SOURCES") : $env.SCIENT_AGENT_ENABLE_SOURCES;
	const enabled = [...(settings ? cfgEnabledProviders.get(settings) : []), ...(listed ?? "").split(/[\s,]+/)];
	return enabled.some(
		id => id === source || id === "*" || id === "all" || (id === "claude" && source === "claude-plugins"),
	);
}
