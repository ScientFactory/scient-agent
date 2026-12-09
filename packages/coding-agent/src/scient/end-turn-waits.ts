/**
 * Whether a session ends its turn instead of blocking in `wait` on its own background work.
 *
 * Oh My Pi tells only the terminal's top-level session to end its turn (`tuiTranscript`): there
 * each background result and message starts the next turn. Over RPC they do the same, so a host
 * such as Scient Desktop gets the same contract: the agent replies and ends its turn, the host
 * shows the session free while the work runs, and the agent resumes when it finishes. Blocking in
 * `wait` would instead hold the turn, so the host shows it working and queues the user's messages.
 *
 * The process's mode decides it, set before any session starts: a `/tan` fork of the host's
 * session is headless like a subagent, yet it must read the same `wait` text as its parent so its
 * prompt cache still hits.
 */
import type { PublishedShellJob } from "../exec/shell-job-controller";
import type { ToolSession } from "../tools";

let rpcHost = false;

/** Called once at startup with whether this process serves an RPC host (`--mode rpc` or `rpc-ui`). */
export function setRpcHost(on: boolean): void {
	rpcHost = on;
}

/** A session of an RPC host that is not a subagent: each of its results starts its next turn. */
export function resultsStartTurns(session: Pick<ToolSession, "taskDepth">): boolean {
	return rpcHost && (session.taskDepth ?? 0) === 0;
}

/** What Oh My Pi tells an external host's agent about its shell jobs: their results reach it only through `wait`. */
const OBSERVED_ONLY = "These jobs do not keep your final answer open.";
/** What an RPC host's agent is told instead: as in the terminal, each result starts its next turn. */
const WAKES = "Each one's result starts your next turn: nothing else left? End your turn.";

/**
 * The notice for shell jobs a command left running. In an RPC host a top-level session's shell jobs
 * start its next turn when they finish, so their notice says so instead of sending the agent to `wait`.
 */
export function shellJobsWakeNotice(notice: string, jobs: readonly Pick<PublishedShellJob, "observeOnly">[]): string {
	// Scient's test fails when Oh My Pi rewords its sentence.
	return jobs.some(job => job.observeOnly) ? notice : notice.replace(OBSERVED_ONLY, WAKES);
}
