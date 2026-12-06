import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { RpcOutputWriter } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-output";
import { spoolFolderPrefix, sweepStaleSpools } from "@oh-my-pi/pi-coding-agent/scient/rpc-spool";

const scratchDirs: string[] = [];

afterEach(() => {
	for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scient-rpc-spool-test-"));
	scratchDirs.push(dir);
	return dir;
}

/** A sink that never completes a write until `resume`, as a host that stopped reading. */
function stalledSink(): { sink: Writable; resume: () => void } {
	const held: Array<() => void> = [];
	let flowing = false;
	const sink = new Writable({
		highWaterMark: 1,
		write(_chunk, _encoding, callback) {
			if (flowing) callback();
			else held.push(callback);
		},
	});
	return {
		sink,
		resume() {
			flowing = true;
			for (const callback of held.splice(0)) callback();
		},
	};
}

/** This process's spool folders in the OS temp dir. */
function ownSpools(): string[] {
	const prefix = spoolFolderPrefix("@omp-rpc-output-").slice(1);
	return fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(prefix));
}

describe("RPC output spool", () => {
	it("spools into a folder named for this process while the host is not reading, and removes it once delivered", async () => {
		const before = new Set(ownSpools());
		const failures: Error[] = [];
		const { sink, resume } = stalledSink();
		const writer = new RpcOutputWriter(sink, error => failures.push(error));
		const frame = `${JSON.stringify({ type: "message_update", text: "x".repeat(1024) })}\n`;
		writer.write(Array.from({ length: 64 }, () => frame));
		const spools = ownSpools().filter(name => !before.has(name));
		expect(spools).toHaveLength(1);
		expect(fs.statSync(path.join(os.tmpdir(), spools[0]!, "output")).size).toBeGreaterThan(32 * 1024);

		resume();
		await writer.close();
		expect(failures).toEqual([]);
		expect(ownSpools().filter(name => !before.has(name))).toEqual([]);
	});

	it("sweeps only the folders whose process is gone", async () => {
		const dir = scratch();
		const names = {
			dead: "scient-agent-rpc-output-999001-AbCdEf",
			live: "scient-agent-rpc-output-999002-GhIjKl",
			own: `scient-agent-rpc-output-${process.pid}-MnOpQr`,
			stockOmp: "omp-rpc-output-StUvWx",
			unrelated: "scient-agent-rpc-output-notapid-YzAbCd",
		};
		for (const name of Object.values(names)) {
			fs.mkdirSync(path.join(dir, name));
			fs.writeFileSync(path.join(dir, name, "output"), "frames\n");
		}
		const removed = await sweepStaleSpools(dir, pid => pid === 999002);
		expect(removed).toEqual([names.dead]);
		expect(fs.readdirSync(dir).sort()).toEqual([names.live, names.own, names.stockOmp, names.unrelated].sort());
	});

	it.skipIf(process.platform === "win32")("treats a process that exists under another user as running", async () => {
		const dir = scratch();
		// pid 1 always exists; an unprivileged kill(1, 0) fails with EPERM.
		fs.mkdirSync(path.join(dir, "scient-agent-rpc-output-1-AbCdEf"));
		expect(await sweepStaleSpools(dir)).toEqual([]);
	});

	it("ignores a temp dir it cannot read", async () => {
		expect(await sweepStaleSpools(path.join(scratch(), "missing"))).toEqual([]);
	});
});
