/**
 * Scient's RPC plan-mode contract on top of Oh My Pi's {@link RpcPlanController}.
 *
 * Oh My Pi's RPC plan controller owns tool swapping, journaled reopen, session-switch
 * reconciliation and `/plan`. This module layers Scient Desktop's RPC host contract onto
 * that single controller:
 * - the `plan` RPC command (`get` | `enter` | `exit`), refusing when `plan.enabled` is
 *   off, when a goal is active, or in `--plan-yolo` / `--no-tools` sessions;
 * - `plan_updated` frames on every transition (from `plan`, `/plan`, approval, or a
 *   session change), and `plan_proposed` frames with the full plan markdown before the
 *   approval select;
 * - interactive Refine follow-up `input` and custom typed select feedback, without
 *   weakening upstream's explicit-approval-only rule.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import feedbackTemplate from "./rpc-plan-feedback.md" with { type: "text" };
import { normalizePlanTitle } from "../plan-mode/approved-plan";
import { cfgPlanEnabled } from "../plan-mode/settings";
import type { AgentSession } from "../session/agent-session";

export type RpcPlanOp = "get" | "enter" | "exit";

export interface RpcPlanCommand {
	op: RpcPlanOp;
}

export interface RpcPlanResult {
	/** Plan mode is on: the agent plans and changes nothing until a plan is approved. */
	enabled: boolean;
	/** The plan file the agent drafts, while plan mode is on. */
	planFilePath?: string;
}

/** Plan mode turned on or off: by `plan`, `/plan`, an approval, or a change of conversation. */
export interface RpcPlanUpdatedFrame extends RpcPlanResult {
	type: "plan_updated";
}

/** The plan the agent proposed, sent before the host is asked to approve it. */
export interface RpcPlanProposedFrame {
	type: "plan_proposed";
	title: string;
	planFilePath: string;
	markdown: string;
}

/** Scient host callbacks layered onto {@link RpcPlanController}. */
export interface RpcPlanHooks {
	/** Called once per on/off transition. */
	onPlanUpdated?: (state: RpcPlanResult) => void;
	/** Called with the full plan markdown strictly before the approval select is sent. */
	onPlanProposed?: (proposed: Omit<RpcPlanProposedFrame, "type">) => void;
	/** Called when the host picks Refine; returns the user's change text, or `undefined` if cancelled. */
	requestRefineFeedback?: (signal: AbortSignal) => Promise<string | undefined>;
	/** Called when the user left a proposal unapproved and the agent now waits for them; not when the call was stopped. */
	onAwaitingUser?: () => void;
}

/** Read the current RPC plan-mode summary from the session. */
export function rpcPlanState(session: Pick<AgentSession, "getPlanModeState">): RpcPlanResult {
	const state = session.getPlanModeState();
	return state?.enabled ? { enabled: true, planFilePath: state.planFilePath } : { enabled: false };
}

/** Build the Scient hooks that emit `plan_updated` and `plan_proposed` frames and prompt for Refine feedback. */
export function rpcPlanHooks(
	output: (frame: RpcPlanProposedFrame | RpcPlanUpdatedFrame) => void,
	requestRefineFeedback: (signal: AbortSignal) => Promise<string | undefined>,
	onAwaitingUser?: () => void,
): RpcPlanHooks {
	return {
		onPlanUpdated: state => output({ type: "plan_updated", ...state }),
		onPlanProposed: proposed => output({ type: "plan_proposed", ...proposed }),
		requestRefineFeedback,
		onAwaitingUser,
	};
}

/** Why a loop ended under an unapproved plan, as hosts read it in the loop's notice. */
export const PLAN_ENDED_LOOP = "Loop mode disabled: the plan was not approved.";

/** The part of loop mode an unapproved plan needs: whether one is on, and its `/loop` command. */
export interface RpcPlanLoop {
	readonly enabled: boolean;
	command(args: string): unknown;
}

/**
 * Ends a loop once a plan is left unapproved. The agent then waits for the user, and a loop still on would
 * send its prompt again and bring the same proposal back.
 *
 * @param loop the session's loop mode
 * @param notify sends the loop's notice to the host
 */
export function endLoopForUnapprovedPlan(
	loop: RpcPlanLoop,
	notify: (frame: { type: "notice"; level: "info"; message: string; source: "loop" }) => void,
): void {
	if (!loop.enabled) return;
	loop.command("off");
	notify({ type: "notice", level: "info", message: PLAN_ENDED_LOOP, source: "loop" });
}

/** Prompt text handed back to the model when the user gave concrete feedback during plan review. */
export function formatCustomPlanFeedback(feedback: string, resolvedTitle: string): string {
	const title = normalizePlanTitle(resolvedTitle).title;
	return prompt.render(feedbackTemplate, { feedback, title }).trim();
}

/** Surface of {@link AgentSession} checked by the `plan` RPC command. */
export type RpcPlanCommandSession = Pick<
	AgentSession,
	"settings" | "getPlanModeState" | "getGoalModeState" | "planYoloConfigured" | "restrictToolNames"
>;

/** Handle the `plan` RPC command (`get` | `enter` | `exit`) through the unified {@link RpcPlanController}. */
export async function handleRpcPlanCommand(
	controller: { setEnabled(enabled: boolean): Promise<void> },
	session: RpcPlanCommandSession,
	command: RpcPlanCommand,
): Promise<RpcPlanResult> {
	switch (command.op) {
		case "get":
			return rpcPlanState(session);
		case "enter": {
			if (!session.getPlanModeState()?.enabled) {
				if (!cfgPlanEnabled.get(session.settings)) {
					throw new Error("Plan mode is disabled (plan.enabled).");
				}
				if (session.planYoloConfigured) {
					throw new Error("Plan mode is unavailable in a --plan-yolo session.");
				}
				if (session.restrictToolNames) {
					throw new Error("Plan mode is unavailable in a --no-tools session.");
				}
				if (session.getGoalModeState()) {
					throw new Error("Drop or finish the goal before planning.");
				}
			}
			await controller.setEnabled(true);
			return rpcPlanState(session);
		}
		case "exit": {
			if (session.getPlanModeState()?.enabled && session.planYoloConfigured) {
				throw new Error("Plan mode is unavailable in a --plan-yolo session.");
			}
			await controller.setEnabled(false);
			return rpcPlanState(session);
		}
		default: {
			const op: never = command.op;
			throw new Error(`Unknown plan op: ${String(op)}`);
		}
	}
}
