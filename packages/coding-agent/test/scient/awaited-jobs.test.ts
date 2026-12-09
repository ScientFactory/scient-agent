import { describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { type AwaitedJobsSession, rpcAwaitedJobs } from "@oh-my-pi/pi-coding-agent/scient/awaited-jobs";

describe("rpcAwaitedJobs", () => {
	it("lists the running jobs the next turn waits on, not a result already in", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const watch = Promise.withResolvers<string>();
		const running = manager.register("bash", "gh run watch 123", async () => watch.promise, { ownerId: "Main" });
		const finished = manager.register("bash", "make", async () => "done", { ownerId: "Main" });
		await manager.getJob(finished)?.promise;
		const session = {
			asyncJobManager: manager,
			wakeSources: { jobs: [running, finished], agents: [], queued: true },
		} as unknown as AwaitedJobsSession;

		expect(rpcAwaitedJobs(session)).toEqual([
			{ id: running, type: "bash", label: "gh run watch 123", startTime: expect.any(Number) },
		]);
		watch.resolve("ok");
	});

	it("is empty when nothing can wake the session", () => {
		const session = { asyncJobManager: new AsyncJobManager({}), wakeSources: undefined } as AwaitedJobsSession;
		expect(rpcAwaitedJobs(session)).toEqual([]);
	});
});
