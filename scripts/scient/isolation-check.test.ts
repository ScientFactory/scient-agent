import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { runIsolationRpc } from "./lib/isolation-rpc";

const answer = 'console.log(JSON.stringify({ type: "response", id: "env", success: true }));';
const waitForEof = "await Bun.stdin.text();";

describe("isolation RPC deadlines", () => {
	it("lets the checker process exit as soon as its child answers and exits", async () => {
		// A referenced timer leaks across the caller's return. Observe process exit,
		// with an outer watchdog shorter than either real production timeout.
		const module = path.join(import.meta.dir, "lib", "isolation-rpc.ts");
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
			import { runIsolationRpc } from ${JSON.stringify(module)};
			const run = await runIsolationRpc([process.execPath, "-e", ${JSON.stringify(answer + waitForEof)}],
				process.env, process.cwd(), message => { throw new Error(message) });
			console.log(run.frames[0].id);
		`,
			],
			{ stdout: "pipe", stderr: "pipe", timeout: 3000 },
		);
		expect(await child.exited).toBe(0);
		expect(await new Response(child.stdout).text()).toBe("env\n");
	});

	it("reports the missing response and closes stdin at the response deadline", async () => {
		const failures: string[] = [];
		const run = await runIsolationRpc(
			[process.execPath, "-e", waitForEof],
			{},
			process.cwd(),
			message => failures.push(message),
			150,
			1000,
		);
		expect(failures).toEqual(["Timed out waiting for the RPC env response."]);
		expect(run.frames).toEqual([]);
	}, 3000);

	it("kills a child that answers but keeps running after stdin closes", async () => {
		const failures: string[] = [];
		const run = await runIsolationRpc(
			[process.execPath, "-e", answer + waitForEof + "setInterval(() => {}, 60000);"],
			{},
			process.cwd(),
			message => failures.push(message),
			1000,
			150,
		);
		expect(run.frames[0]?.id).toBe("env");
		expect(failures).toEqual(["The agent did not exit after stdin closed."]);
	}, 3000);

	it("reports a nonzero exit status after answering and closing stdin", async () => {
		const failures: string[] = [];
		const run = await runIsolationRpc(
			[process.execPath, "-e", `${answer}${waitForEof}process.exit(23);`],
			{},
			process.cwd(),
			message => failures.push(message),
			1000,
			1000,
		);
		expect(run.frames[0]?.id).toBe("env");
		expect(failures).toEqual(["The agent exited with status 23."]);
	}, 3000);

	it("closes and kills the child before invoking a throwing fail callback", async () => {
		await expect(
			runIsolationRpc(
				[process.execPath, "-e", `${answer}${waitForEof}setInterval(() => {}, 60000);`],
				{},
				process.cwd(),
				message => {
					throw new Error(message);
				},
				1000,
				150,
			),
		).rejects.toThrow("The agent did not exit after stdin closed.");
	}, 3000);
});
