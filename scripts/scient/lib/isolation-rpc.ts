import { within } from "./within";

export const SHELL_ENV_MARKER = "isolation-check-env";

export interface RpcRun {
	readonly frames: Record<string, unknown>[];
	readonly stderr: string;
}

export async function runIsolationRpc(
	cmd: string[],
	env: Record<string, string>,
	cwd: string,
	fail: (message: string) => void,
	responseMs = 60_000,
	exitMs = 15_000,
): Promise<RpcRun> {
	const child = Bun.spawn(cmd, { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const stderr = new Response(child.stderr).text();
	const frames: Record<string, unknown>[] = [];
	const done = Promise.withResolvers<void>();
	const reader = (async () => {
		let buffer = "";
		const decoder = new TextDecoder();
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line.trim()) continue;
				try {
					const frame = JSON.parse(line) as Record<string, unknown>;
					frames.push(frame);
					if (frame.type === "response" && frame.id === "env") done.resolve();
				} catch {
					fail(`RPC stdout carried a line that is not JSON: ${line.slice(0, 120)}`);
				}
			}
		}
		done.resolve();
	})();
	child.stdin.write(`${JSON.stringify({ id: "negotiate", type: "negotiate_protocol", protocolVersion: 2 })}\n`);
	child.stdin.write(`${JSON.stringify({ id: "state", type: "get_state" })}\n`);
	// The agent's shell has its own `env`, which shell-quotes values (a Windows
	// path, for one) unless QUOTING_STYLE asks for them literally.
	const command = `echo ${SHELL_ENV_MARKER}; QUOTING_STYLE=literal env`;
	child.stdin.write(`${JSON.stringify({ id: "env", type: "bash", command })}\n`);
	if ((await within(done.promise, responseMs, "timeout")) === "timeout")
		fail("Timed out waiting for the RPC env response.");
	child.stdin.end();
	const exited = await within(child.exited, exitMs, "timeout" as const);
	if (exited === "timeout") {
		fail("The agent did not exit after stdin closed.");
		child.kill("SIGKILL");
		await child.exited;
	}
	await reader;
	return { frames, stderr: await stderr };
}
