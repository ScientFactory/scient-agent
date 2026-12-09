import { afterEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { setRpcHost } from "@oh-my-pi/pi-coding-agent/scient/end-turn-waits";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";

function description(extra: Partial<ToolSession> = {}): string {
	return new WaitTool({
		cwd: process.cwd(),
		settings: Settings.isolated(),
		getAgentId: () => "Main",
		...extra,
	} as unknown as ToolSession).description;
}

describe("wait in an RPC host", () => {
	afterEach(() => setRpcHost(false));

	it("tells the host's agent to end its turn while its own work runs", () => {
		setRpcHost(true);
		expect(description()).toContain("End your turn instead");
	});

	it("keeps a subagent, and any session outside an RPC host, blocking", () => {
		setRpcHost(true);
		expect(description({ taskDepth: 1 })).toContain("Call `wait` right away");
		setRpcHost(false);
		expect(description()).toContain("Call `wait` right away");
	});
});
