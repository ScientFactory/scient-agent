import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async";
import { Settings } from "../../src/config/settings";
import { releaseShellSessions } from "../../src/exec/bash-executor";
import { cfgDisplayShellVisualization } from "../../src/modes/settings";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";

let tmp: TempDir;
let cwd: string;
let manager: AsyncJobManager;

beforeEach(() => {
	tmp = TempDir.createSync("@scient-shell-trace-");
	cwd = tmp.path();
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	await manager.dispose();
	releaseShellSessions(cwd);
	await tmp.remove();
});

function createBashTool(settings: Record<string, unknown> = {}): BashTool {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
			"astGrep.enabled": false,
			"astEdit.enabled": false,
			"grep.enabled": false,
			"glob.enabled": false,
			...settings,
		}),
	};
	return new BashTool(session);
}

describe("bash execution traces", () => {
	it("stay off by default and neither stream nor return a trace", async () => {
		const defaults = Settings.isolated();
		expect(cfgDisplayShellVisualization.default).toBe(false);
		expect(cfgDisplayShellVisualization.get(defaults)).toBe(false);

		const tool = createBashTool();
		const streamedTraces: unknown[] = [];
		const result = await tool.execute("scient-trace-default", { command: "echo hello" }, undefined, update => {
			if (update.details?.trace !== undefined) streamedTraces.push(update.details.trace);
		});
		expect(streamedTraces).toEqual([]);
		expect(result.details?.trace).toBeUndefined();
		expect(result.content.find(block => block.type === "text")?.text).toContain("hello");
	});

	it("record a trace when the user turns display.shellVisualization on", async () => {
		const tool = createBashTool({ "display.shellVisualization": true });
		const streamedTraces: unknown[] = [];
		const result = await tool.execute("scient-trace-enabled", { command: "echo hello" }, undefined, update => {
			if (update.details?.trace !== undefined) streamedTraces.push(update.details.trace);
		});
		expect(result.details?.trace ?? streamedTraces[0]).toBeDefined();
		expect(result.content.find(block => block.type === "text")?.text).toContain("hello");
	});
});
