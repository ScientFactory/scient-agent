import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager, holdsOwnerRun } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { setRpcHost } from "@oh-my-pi/pi-coding-agent/scient/end-turn-waits";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";

let dir: TempDir;
let manager: AsyncJobManager;
let completed: string[];

/** A session of a process serving an RPC host, as `--mode rpc-ui` runs Scient Desktop's threads. */
function session(extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => dir.path(),
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		asyncJobManager: manager,
		backgroundLifecycle: "externalHost",
		settings: Settings.isolated(),
		...extra,
	} as ToolSession;
}

async function launch(command: string, extra: Partial<ToolSession> = {}, timeout?: number) {
	const result = await new BashTool(session(extra)).execute("launch", { command, timeout });
	const text = result.content.find(part => part.type === "text")?.text ?? "";
	const id = result.details?.backgroundJobs?.[0]?.id;
	const job = id ? manager.getJob(id) : undefined;
	if (!job) throw new Error(`expected a background job: ${text}`);
	return { job, text };
}

beforeEach(() => {
	dir = TempDir.createSync("scient-rpc-shell-wake-");
	completed = [];
	manager = new AsyncJobManager({ backgroundLifecycle: "externalHost" });
	manager.registerDeliverySink("Main", jobId => void completed.push(jobId));
});

afterEach(async () => {
	setRpcHost(false);
	manager.cancelAll();
	await manager.dispose();
	releaseShellSessions(dir.path());
	await dir.remove();
});

describe("shell jobs in an RPC host", () => {
	it("start the agent's next turn, with or without a deadline, and say so", async () => {
		setRpcHost(true);
		for (const timeout of [undefined, 30]) {
			const { job, text } = await launch("sleep 30 &", {}, timeout);
			expect(job.deadlineAt === undefined).toBe(timeout === undefined);
			expect(holdsOwnerRun(job)).toBe(true);
			expect(text).toContain("Each one's result starts your next turn");
			expect(text).not.toContain("do not keep your final answer open");
		}
	});

	it("deliver even a quick success instead of finishing silently", async () => {
		setRpcHost(true);
		const { job } = await launch("(sleep 0.3; printf done > marker) &");
		await job.promise;
		expect(job.quiet).not.toBe(true);
		expect(completed).toContain(job.id);
	});

	it("start the next turn from eval's shell too", async () => {
		setRpcHost(true);
		const result = await runEvalShell({ command: "sleep 30 &" }, { session: session() });
		const [job] = manager.getRunningJobs();
		expect(job && holdsOwnerRun(job)).toBe(true);
		expect(result.output).toContain("Each one's result starts your next turn");
	});

	it("stay observed only for a subagent, and outside an RPC host", async () => {
		setRpcHost(true);
		const subagent = await launch("sleep 30 &", { taskDepth: 1 });
		expect(holdsOwnerRun(subagent.job)).toBe(false);
		expect(subagent.text).toContain("do not keep your final answer open");
		setRpcHost(false);
		const outside = await launch("sleep 30 &");
		expect(holdsOwnerRun(outside.job)).toBe(false);
		expect(outside.text).toContain("do not keep your final answer open");
	});

	it("are not described to the agent as results it must wait for", () => {
		setRpcHost(true);
		const description = new WaitTool(session({ settings: Settings.isolated({ "launch.enabled": false }) }))
			.description;
		expect(description).toContain("End your turn; its arrival wakes you.");
		expect(description).not.toContain("it will not keep the run open");
	});
});
