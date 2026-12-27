import { expect, it } from "bun:test";
import * as path from "node:path";
import * as url from "node:url";
import { TempDir } from "@oh-my-pi/pi-utils";

const hostEnvUrl = url.pathToFileURL(path.join(import.meta.dir, "..", "..", "src", "scient", "host-env.ts")).href;

/** Reads `HOST_ENV_PROBE` as the host's, in a process of its own: the module records the launch once, at import. */
async function hostValue(cwd: string, before = ""): Promise<string> {
	const script = `${before}
const { hostEnvValue } = await import(${JSON.stringify(hostEnvUrl)});
process.stdout.write(String(hostEnvValue("HOST_ENV_PROBE")));`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		cwd,
		env: { ...process.env, HOST_ENV_PROBE: "host" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

it("starts in a folder that is gone, which has no .env files to tell apart", async () => {
	using dir = TempDir.createSync("host-env-");
	// What a deleted working directory does, on every platform: Windows keeps such a folder alive.
	const gone = `process.cwd = () => { throw new Error("ENOENT: process.cwd failed"); };`;
	expect(await hostValue(dir.path(), gone)).toBe("host");
});

it.skipIf(process.platform === "win32")("starts after its working directory was deleted", async () => {
	using dir = TempDir.createSync("host-env-");
	const gone = `(await import("node:fs")).rmSync(process.cwd(), { recursive: true });`;
	expect(await hostValue(dir.path(), gone)).toBe("host");
});
