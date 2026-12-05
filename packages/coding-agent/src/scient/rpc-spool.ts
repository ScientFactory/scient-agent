import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

/**
 * The RPC output spool: when a host stops reading, Oh My Pi spools the frames
 * it cannot deliver to temporary files, at most 128 MiB undelivered, and
 * removes them when they drain or the process exits normally. A host that
 * kills the agent leaves them behind.
 *
 * Scient Agent names the spool folder for the owning process, so a later agent
 * removes the folders whose process is gone.
 */

/** Folder names: `scient-agent-rpc-output-<pid>-<random>`. */
const FOLDER = /^scient-agent-rpc-output-(\d+)-/;

/** The spool folder prefix for Oh My Pi's `@omp-rpc-output-`: Scient Agent's name and this process's id. */
export function spoolFolderPrefix(upstreamPrefix: string, pid = process.pid): string {
	return `@scient-agent-${upstreamPrefix.replace(/^@omp-/, "")}${pid}-`;
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Removes the spool folders in `dir` whose process is no longer running, and
 * returns their names. Folders of a running process, this process's own, and
 * anything named otherwise (a stock `omp`'s `omp-rpc-output-*` among them) stay.
 */
export async function sweepStaleSpools(
	dir: string = os.tmpdir(),
	isAlive: (pid: number) => boolean = processIsAlive,
): Promise<string[]> {
	const removed: string[] = [];
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch {
		return removed;
	}
	for (const name of names) {
		const pid = Number(FOLDER.exec(name)?.[1]);
		if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || isAlive(pid)) continue;
		try {
			await fs.rm(path.join(dir, name), { recursive: true, force: true });
			removed.push(name);
		} catch (error) {
			logger.debug("Stale RPC output spool not removed", { name, error: String(error) });
		}
	}
	return removed;
}

/** Starts a sweep without delaying the caller; failures are only logged. */
export function startStaleSpoolSweep(): void {
	sweepStaleSpools().then(
		removed => {
			if (removed.length > 0) logger.debug("Removed stale RPC output spools", { removed });
		},
		error => logger.debug("Stale RPC output spool sweep failed", { error: String(error) }),
	);
}
