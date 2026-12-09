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
