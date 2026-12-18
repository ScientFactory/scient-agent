import { APP_NAME } from "@oh-my-pi/pi-utils/dirs";
import { PRODUCT_VERSION, UPSTREAM } from "@oh-my-pi/pi-utils/scient/product";
import type { RpcReadyFrame } from "../modes/rpc/rpc-types";
import { AGENT_PLUGIN_VERSIONS } from "../discovery/agent-plugin-versions";
import { BUILD_ID } from "./build-id";

/**
 * What a host needs to recognise this executable and decide whether it can
 * drive it, printed as one JSON line by `--runtime-info`. The RPC protocol
 * itself carries no product identity, so a host reads this before it starts
 * `--mode rpc`.
 */
export interface RuntimeInfo {
	/** Product name; a host refuses an executable that reports another one. */
	product: string;
	/** Scient Agent release version. */
	version: string;
	/** The Oh My Pi release this build derives from; RPC and session compatibility follow it. */
	upstream: { name: string; version: string; commit: string };
	rpcProtocolVersions: RpcReadyFrame["supportedProtocolVersions"];
	/** Source revision of this build, or "source" when it was not built by Scient's workflow. */
	buildId: string;
	/**
	 * Scient's own commands a host may run. An executable without one reads the word as a
	 * prompt, so a host checks this list instead of guessing from the version.
	 */
	hostCommands: string[];
	/**
	 * Plugin discovery sources a host may name in `SCIENT_AGENT_ENABLE_SOURCES`. An executable
	 * that does not list a source has no reader for it, so a host checks this list before it offers it.
	 */
	enableSources: string[];
	/**
	 * Environment variables a host may set that an older executable ignores, so a host checks this
	 * list before it relies on one: `SCIENT_AGENT_CODEX_REMOTE_PLUGINS`, the Codex plugins from
	 * OpenAI's online catalogs that `codex-plugins` loads; `SCIENT_AGENT_DISABLE_PLUGIN_HOOKS`, set to
	 * `1` to run a session (a host's background or helper session) and its subagents without
	 * portable plugin hooks. Hooks are on unless a host sets it; `SCIENT_AGENT_PLUGIN_DATA_DIRS`, a
	 * JSON object mapping an absolute package root to an absolute data directory: each listed package
	 * runs its portable hooks, and only those, with that directory as `PLUGIN_DATA`, so agents that
	 * share a package share its data while the host delivers its skills and MCP servers itself.
	 */
	hostEnvironment: string[];
	/**
	 * Agent Plugins support: every specification version whose packages this executable loads, and
	 * the components it runs from them. Exactly
	 * `{ versions: ["1.0.0", "1.1.0"], components: ["skills", "mcp", "hooks"] }` in this release; a
	 * host offers a package, or tells the person a component will not run, by these lists.
	 */
	agentPlugins: { versions: string[]; components: string[] };
	/** Broker transports this executable accepts in SCIENT_AGENT_AUTH_BROKER_URL. */
	authBrokerTransports: string[];
	capabilities?: { modelDiscoveryRefresh?: boolean };
}

export function formatRuntimeInfo(): string {
	const info: RuntimeInfo = {
		product: APP_NAME,
		version: PRODUCT_VERSION,
		upstream: UPSTREAM,
		rpcProtocolVersions: [1, 2],
		buildId: BUILD_ID,
		capabilities: { modelDiscoveryRefresh: true },
		hostCommands: ["apps", "dictate", "mcp"],
		enableSources: ["claude-plugins", "codex-plugins"],
		hostEnvironment: [
			"SCIENT_AGENT_CODEX_REMOTE_PLUGINS",
			"SCIENT_AGENT_DISABLE_PLUGIN_HOOKS",
			"SCIENT_AGENT_PLUGIN_DATA_DIRS",
		],
		agentPlugins: { versions: [...AGENT_PLUGIN_VERSIONS], components: ["skills", "mcp", "hooks"] },
		authBrokerTransports: process.platform === "win32" ? ["http"] : ["http", "unix"],
	};
	return `${JSON.stringify(info)}\n`;
}
