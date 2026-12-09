import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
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
		expect(description()).toContain("End your turn; its arrival wakes you.");
	});

	it("keeps a subagent, and any session outside an RPC host, blocking", () => {
		setRpcHost(true);
		expect(description({ taskDepth: 1 })).toContain("Call `wait` right away");
		setRpcHost(false);
		expect(description()).toContain("Call `wait` right away");
	});
});

/** Back-to-back waits on one running `bash` job of `Main`; the last wait's notice. */
async function repeatedWaitNotice(holdsRun: boolean): Promise<string | undefined> {
	vi.useFakeTimers();
	const manager = new AsyncJobManager({ onJobComplete: () => {} });
	const run = Promise.withResolvers<string>();
	manager.register("bash", "bun test", async () => run.promise, { ownerId: "Main", holdsRun });
	const tool = new WaitTool({
		cwd: process.cwd(),
		settings: Settings.isolated({ "launch.enabled": false }),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		backgroundLifecycle: "externalHost",
		getAgentId: () => "Main",
	} as unknown as ToolSession);
	let last: Awaited<ReturnType<WaitTool["execute"]>> | undefined;
	for (let index = 0; index < 2; index++) {
		let settled = false;
		const waiting = tool.execute("idle-wait", {}).finally(() => {
			settled = true;
		});
		// Without a prompt cache, a wait on a job blocks four minutes at most.
		for (let second = 0; second <= 240 && !settled; second++) {
			for (let tick = 0; tick < 100; tick++) await Promise.resolve();
			vi.advanceTimersByTime(1_000);
		}
		for (let tick = 0; tick < 100; tick++) await Promise.resolve();
		expect(settled).toBe(true);
		last = await waiting;
	}
	run.resolve("done");
	const notice = last?.content.slice(1).find(block => block.type === "text");
	return notice?.type === "text" ? notice.text : undefined;
}

describe("back-to-back waits in an RPC host", () => {
	afterEach(() => {
		setRpcHost(false);
		vi.useRealTimers();
	});

	it("keep the agent waiting on a shell job whose result will not start a turn", async () => {
		setRpcHost(true);
		const notice = await repeatedWaitNotice(false);
		expect(notice).toContain("Use `wait` again");
		expect(notice).not.toContain("End your turn");
	}, 30_000);

	it("still end the turn on work whose result starts the next one", async () => {
		setRpcHost(true);
		expect(await repeatedWaitNotice(true)).toContain("End your turn");
	}, 30_000);
});
