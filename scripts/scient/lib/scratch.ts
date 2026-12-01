import * as fs from "node:fs";

/**
 * Remove a check's scratch folder. Windows refuses to remove a folder a running
 * process still holds, and a helper the agent started can outlive it by a
 * moment. Returns a failure when the folder is still held seconds later: a
 * process the agent left behind.
 */
export function removeScratch(dir: string): string | undefined {
	const deadline = Date.now() + 10_000;
	for (;;) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
			return undefined;
		} catch (error) {
			if (Date.now() > deadline)
				return `a process the agent started still holds its folders after it exited: ${error}`;
			Bun.sleepSync(250);
		}
	}
}
