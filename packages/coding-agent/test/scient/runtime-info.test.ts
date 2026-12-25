import { describe, expect, it } from "bun:test";
import { BUILD_ID } from "@oh-my-pi/pi-coding-agent/scient/build-id";
import { formatRuntimeInfo, type RuntimeInfo } from "@oh-my-pi/pi-coding-agent/scient/runtime-info";
import { PRODUCT_VERSION, UPSTREAM } from "@oh-my-pi/pi-utils/scient/product";

describe("--runtime-info", () => {
	it("prints one JSON line a host can check before it starts RPC mode", () => {
		const output = formatRuntimeInfo();
		expect(output.endsWith("\n")).toBe(true);
		expect(output.trimEnd().includes("\n")).toBe(false);
		const info = JSON.parse(output) as RuntimeInfo;
		// The exact lists belong to the compatibility job, which asks a real binary; these are what hosts rely on.
		expect(info).toMatchObject({
			product: "scient-agent",
			version: PRODUCT_VERSION,
			upstream: UPSTREAM,
			buildId: BUILD_ID,
		});
		expect(info.capabilities?.modelDiscoveryRefresh).toBe(true);
		expect(info.rpcProtocolVersions).toContain(2);
		expect(info.hostCommands).toEqual(expect.arrayContaining(["apps", "dictate", "mcp"]));
		expect(info.enableSources).toEqual(expect.arrayContaining(["claude-plugins", "codex-plugins"]));
		expect(info.hostEnvironment).toContain("SCIENT_AGENT_CODEX_REMOTE_PLUGINS");
		expect(info.hostEnvironment).toContain("SCIENT_AGENT_DISABLE_PLUGIN_HOOKS");
		expect(info.hostEnvironment).toContain("SCIENT_AGENT_PLUGIN_DATA_DIRS");
	});

	it("reports Agent Plugins support in the shape Desktop reads", () => {
		const info = JSON.parse(formatRuntimeInfo()) as RuntimeInfo;
		expect(info.agentPlugins).toEqual({ versions: ["1.0.0", "1.1.0"], components: ["skills", "mcp", "hooks"] });
	});
});
