/**
 * The background jobs a session's next turn waits on, for an RPC host that shows them while the
 * agent's turn is over (Scient Desktop's "Waiting · <command>" with a Stop for each).
 *
 * The session already knows which of its jobs will start its next turn (`wakeSources`); `get_state`
 * reports only whether there are any (`hasPendingAsyncWork`). A host reads this list after each
 * turn ends: every finished job starts a turn, whose end reports the jobs still running.
 */
import type { AsyncJobType } from "../async/job-manager";
import type { AgentSession } from "../session/agent-session";

export interface RpcAwaitedJob {
	id: string;
	type: AsyncJobType;
	/** The job's label; for `bash`, its command. */
	label: string;
	/** What the job is for, in the model's words, when the call that started it said. */
	intent?: string;
	/** Epoch ms when the job started. */
	startTime: number;
}

export type AwaitedJobsSession = Pick<AgentSession, "wakeSources" | "asyncJobManager">;

/** The running jobs whose results start `session`'s next turn. A result already delivered is not one. */
export function rpcAwaitedJobs(session: AwaitedJobsSession): RpcAwaitedJob[] {
	const manager = session.asyncJobManager;
	const ids = session.wakeSources?.jobs;
	if (!manager || !ids) return [];
	return ids.flatMap(id => {
		const job = manager.getJob(id);
		if (job?.status !== "running") return [];
		return [
			{
				id: job.id,
				type: job.type,
				label: job.label,
				...(job.intent ? { intent: job.intent } : {}),
				startTime: job.startTime,
			},
		];
	});
}
