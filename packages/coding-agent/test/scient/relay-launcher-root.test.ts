import { afterEach, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	refreshRelayNativeHost,
	writeRelayNativeHost,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/native-host-manifest";

let home: TempDir;

beforeEach(async () => {
	home = await TempDir.create("scient-relay-launcher-root-");
});

afterEach(async () => {
	await home.remove();
});

it.skipIf(process.platform === "win32")(
	"hands a host-assigned root to the native host Chrome starts without it, even after a bare-env refresh",
	async () => {
		const dir = home.join("relay");
		const source = home.join("print-root.ts");
		await Bun.write(source, "process.stdout.write(JSON.stringify(process.env.SCIENT_AGENT_ROOT ?? null));\n");
		const options = { platform: "linux" as const, home: home.path(), dir, command: [process.execPath, source] };
		// Chrome's environment: none of the launching host's variables.
		const runHost = async () => {
			const host = Bun.spawn([path.join(dir, "native-host")], {
				cwd: home.path(),
				env: { HOME: home.path(), PATH: process.env.PATH },
				stdout: "pipe",
			});
			const printed = await new Response(host.stdout).json();
			expect(await host.exited).toBe(0);
			return printed;
		};
		const root = home.join("Scient Desktop's agent root");
		await writeRelayNativeHost([], { ...options, env: { SCIENT_AGENT_ROOT: root } });
		expect(await runHost()).toBe(root);
		// A startup refresh from a process without the assignment keeps it.
		await refreshRelayNativeHost([], { ...options, env: {} });
		expect(await runHost()).toBe(root);
	},
);
