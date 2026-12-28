/**
 * Plan mode for RPC hosts (`--mode rpc` and `--mode rpc-ui`; `--no-ui` hosts get no plan mode).
 *
 * `/plan` enters and leaves plan mode through this controller. While plan mode is on, the agent's
 * `propose` asks the host to approve the plan with an approval-flagged select that names the plan file,
 * so the host can open it. Only an explicit approve answer approves; any other outcome keeps planning.
 * Plan mode belongs to one transcript: a new, switched or forked session, or a reopened one, starts outside it.
 */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { normalizePlanTitle, type PlanApprovalDetails, resolveApprovedPlan } from "../../plan-mode/approved-plan";
import { autosaveApprovedPlan } from "../../plan-mode/plan-autosave";
import { listPlanFiles, readPlanFile, resolvePlanFilePath } from "../../plan-mode/plan-files";
import { enterPlanTools, leavePlanTools, type PlanToolSnapshot, snapshotPlanTools } from "../../plan-mode/plan-tools";
import planModeApprovedPrompt from "../../prompts/system/plan-mode-approved.md" with { type: "text" };
import rpcPlanNotApprovedPrompt from "../../prompts/system/rpc-plan-not-approved.md" with { type: "text" };
import type { AgentSession } from "../../session/agent-session";
import type { SessionManager } from "../../session/session-manager";
import type { PlanProposalHandler } from "../../tools/resolve";
import { ToolError } from "../../tools/tool-errors";
// scient(SA-PLAN-MODE): begin - Layer Scient's plan_updated, plan_proposed and Refine feedback hooks onto upstream's controller.
import { formatCustomPlanFeedback, type RpcPlanHooks, type RpcPlanResult } from "../../scient/rpc-plan";
// scient(SA-PLAN-MODE): end

const DEFAULT_PLAN_FILE_URL = "local://PLAN.md";
export const RPC_PLAN_APPROVE_OPTION = "Approve and execute";
export const RPC_PLAN_REFINE_OPTION = "Refine plan";
/** Plan lines the approval title previews; the host opens the plan file for the rest. */
const PREVIEW_LINES = 12;

/** The approval select the controller asks the host to show. */
export interface RpcPlanApprovalRequest {
	title: string;
	options: string[];
	/** Absolute path of the plan file under review. */
	planFilePath: string;
}

/** Shows a plan approval and resolves the picked option, or `undefined` when it was dismissed or aborted. */
export type RpcPlanApprovalPrompt = (
	request: RpcPlanApprovalRequest,
	signal: AbortSignal,
) => Promise<string | undefined>;

/** The session surface plan mode drives: its journal, plan state, proposal handler and tool roster. */
export type RpcPlanSession = Pick<
	AgentSession,
	| "settings"
	| "isStreaming"
	| "getPlanModeState"
	| "setPlanModeState"
	| "setPlanProposalHandler"
	| "setPlanReferencePath"
	| "markPlanReferenceSent"
	| "awaitUserBeforePlanDecision"
	| "sendPlanModeContext"
	| "getEnabledToolNames"
	| "getMountedToolCommandNames"
	| "getAllToolNames"
	| "hasBuiltInTool"
	| "setActiveToolsByName"
	| "restoreNonMCPToolPresentation"
	| "proposeHeadRefresh"
> & {
	sessionManager: Pick<
		SessionManager,
		"appendModeChange" | "getArtifactsDir" | "getSessionId" | "getCwd" | "getBranch"
	>;
};

/** The tool selection before plan mode, restored when it ends. */
interface ToolPresentation extends PlanToolSnapshot {
	/** The transcript plan mode belongs to: a failed restore after a switch moves plan mode to the new one explicitly. */
	sessionId: string;
}

export class RpcPlanController {
	readonly #session: RpcPlanSession;
	readonly #requestApproval: RpcPlanApprovalPrompt;
	// scient(SA-PLAN-MODE): begin - Track reported plan-mode transitions for Scient host frames.
	readonly #hooks: RpcPlanHooks | undefined;
	#reportedEnabled = false;
	// scient(SA-PLAN-MODE): end
	/** Closes the open approval when plan mode ends under it. */
	#review: AbortController | undefined;
	/** The tool selection plan mode replaced; set while plan mode is on. */
	#previousTools: ToolPresentation | undefined;
	/** Bumped each time plan mode is left, so an entry still awaiting can tell a reset or session switch overtook it. */
	#epoch = 0;
	/** The tool restore of a plan mode exit still in flight; entering waits for it before it snapshots the tools. */
	#restoring: Promise<void> | undefined;

	/** The `propose` handler installed while plan mode is on. */
	readonly #onProposal: PlanProposalHandler = (title, signal) => this.#handleProposal(title, signal);

	/**
	 * Creates the plan mode controller of one RPC session.
	 *
	 * @param session the session whose plan mode this controller drives
	 * @param requestApproval shows a plan approval to the host
	 */
	// scient(SA-PLAN-MODE): begin - Accept optional Scient host hooks while preserving upstream's 2-arg signature.
	constructor(session: RpcPlanSession, requestApproval: RpcPlanApprovalPrompt, hooks?: RpcPlanHooks) {
		this.#session = session;
		this.#requestApproval = requestApproval;
		this.#hooks = hooks;
		// scient(SA-PLAN-MODE): end
		// A transcript reopened in plan mode starts outside it, as a new, switched or forked one does.
		this.#leaveJournaledPlanMode();
	}

	/**
	 * Leaves plan mode after the session moved to another transcript; the host calls it from the session's switch
	 * reconciler.
	 *
	 * @returns once plan mode and its tool set are reset
	 */
	async reconcileSessionSwitch(): Promise<void> {
		await this.#reset();
		this.#leaveJournaledPlanMode();
	}

	/**
	 * Enters or leaves plan mode; a request for the current state changes nothing.
	 *
	 * @param enabled whether plan mode should be on
	 * @returns once the mode and its tool set are applied
	 */
	async setEnabled(enabled: boolean): Promise<void> {
		if (enabled) await this.#enter();
		else await this.#exit();
	}

	/**
	 * Turns plan mode on with the plan tool set, installs the proposal handler and journals the change.
	 * shortcut: keeps the session's model instead of switching to the `plan` model role as the TUI and ACP do; add the switch (and its restore on reopen) when RPC hosts need it.
	 */
	async #enter(): Promise<void> {
		const session = this.#session;
		// A reset bumps the epoch; a session switch changes the transcript before its reconciler runs that reset.
		// Both are read before any await, so an entry asked for on one transcript never lands on the next.
		const epoch = this.#epoch;
		const sessionId = session.sessionManager.getSessionId();
		const superseded = () => epoch !== this.#epoch || session.sessionManager.getSessionId() !== sessionId;
		// An exit still restoring tools would hand this entry the plan tool set as its snapshot; its failure is the exit's to report.
		await this.#restoring?.catch(() => {});
		if (superseded()) return;
		const previous = session.getPlanModeState();
		if (previous?.enabled) return;

		const planFilePath = previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL;
		// Saved before the switch: a reset during it queues its restore behind the switch on the tool registry.
		const presentation: ToolPresentation = { ...snapshotPlanTools(session), sessionId };
		this.#previousTools = presentation;
		try {
			await enterPlanTools(
				session,
				{
					enabled: true,
					planFilePath,
					workflow: previous?.workflow ?? "parallel",
					reentry: previous !== undefined,
				},
				presentation,
			);
		} catch (error) {
			if (epoch === this.#epoch) this.#previousTools = undefined;
			throw error;
		}
		// A reset or session switch during an await owns leaving plan mode; nothing may land in the new transcript.
		if (superseded()) return;
		session.setPlanProposalHandler(this.#onProposal);
		if (session.isStreaming) {
			await session.sendPlanModeContext({ deliverAs: "steer" });
			if (superseded()) return;
		}
		// scient(SA-PLAN-MODE): begin - Notify host when plan mode turns on.
		this.#reportPlanUpdated({ enabled: true, planFilePath });
		// scient(SA-PLAN-MODE): end
		session.sessionManager.appendModeChange("plan", { planFilePath });
	}

	/**
	 * Turns plan mode off, restores the prior tool set and journals the change.
	 *
	 * @param approvedPlanFilePath the plan approved on the way out, if any
	 */
	async #exit(approvedPlanFilePath?: string): Promise<void> {
		const wasPlanning = this.#session.getPlanModeState()?.enabled === true;
		const sessionId = this.#session.sessionManager.getSessionId();
		const left = await this.#reset();
		// A session switch during the restore moved to a transcript this exit does not belong to.
		if (this.#session.sessionManager.getSessionId() !== sessionId) return;
		if (left && wasPlanning) {
			this.#session.sessionManager.appendModeChange(
				"none",
				approvedPlanFilePath ? { approvedPlanFilePath } : undefined,
			);
		}
	}

	/**
	 * Leaves the plan mode this controller entered, without journaling: closes an open approval and restores the prior tool set.
	 *
	 * @returns whether there was such plan mode to leave
	 */
	async #reset(): Promise<boolean> {
		const session = this.#session;
		const previous = this.#previousTools;
		this.#epoch++;
		// Plan mode this controller did not enter (`--plan-yolo`) belongs to its owner, which restores its own tools.
		if (!previous) return false;
		const state = session.getPlanModeState();
		this.#review?.abort();
		session.setPlanProposalHandler(null);

		// This exit owns the snapshot from here on, so an entry after it saves its own and keeps it.
		this.#previousTools = undefined;
		// A failed restore keeps plan state and its tools, so leaving can be retried.
		// Entries wait for the restore to settle, so none can have replaced the state meanwhile.
		const restoring = leavePlanTools(session, previous);
		this.#restoring = restoring;
		try {
			await restoring;
			// scient(SA-PLAN-MODE): begin - Notify host when plan mode turns off.
			this.#reportPlanUpdated({ enabled: false });
			// scient(SA-PLAN-MODE): end
			return true;
		} catch (error) {
			const sessionId = session.sessionManager.getSessionId();
			if (sessionId !== previous.sessionId) {
				// After a session switch the new transcript starts its own plan mode on its own plan file, and journals it.
				session.setPlanModeState({
					enabled: true,
					planFilePath: DEFAULT_PLAN_FILE_URL,
					workflow: state?.workflow ?? "parallel",
					reentry: false,
				});
				session.sessionManager.appendModeChange("plan", { planFilePath: DEFAULT_PLAN_FILE_URL });
			}
			this.#previousTools = { ...previous, sessionId };
			session.setPlanProposalHandler(this.#onProposal);
			throw error;
		} finally {
			if (this.#restoring === restoring) this.#restoring = undefined;
		}
	}

	/** Records the exit of a transcript whose journal ends in plan mode, which this controller does not restore. */
	#leaveJournaledPlanMode(): void {
		const sessionManager = this.#session.sessionManager;
		const last = sessionManager.getBranch().findLast(entry => entry.type === "mode_change");
		if (last?.type === "mode_change" && last.mode === "plan") sessionManager.appendModeChange("none");
	}
	// scient(SA-PLAN-MODE): begin - Emit plan_updated once per on/off transition.

	#reportPlanUpdated(state: RpcPlanResult): void {
		if (state.enabled === this.#reportedEnabled) return;
		this.#reportedEnabled = state.enabled;
		this.#hooks?.onPlanUpdated?.(state);
	}
	// scient(SA-PLAN-MODE): end

	/**
	 * Asks the host to approve a proposed plan and applies the answer.
	 *
	 * @param title the title the agent passed to `propose`
	 * @param signal aborts with the proposing tool call
	 * @returns the `propose` result the agent reads
	 */
	async #handleProposal(title: string, signal?: AbortSignal): Promise<AgentToolResult<PlanApprovalDetails>> {
		const session = this.#session;
		const state = session.getPlanModeState();
		if (!state?.enabled) throw new ToolError("Plan mode is not active.");
		// Leaving bumps the epoch at once but keeps the state until its tools are gone; re-entering replaces the state.
		const epoch = this.#epoch;
		const ended = () => this.#epoch !== epoch || session.getPlanModeState() !== state;
		// Planning goes on only in a plan mode entered again since this proposal.
		const replanning = () => {
			const current = session.getPlanModeState();
			return current !== state && current?.enabled === true;
		};

		// Find the plan the agent wrote.
		const planFileOptions = {
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			cwd: session.sessionManager.getCwd(),
		};
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url => readPlanFile(url, planFileOptions),
			listPlanFiles: () => listPlanFiles(planFileOptions),
		});
		const details: PlanApprovalDetails = { planFilePath, title: resolvedTitle, planExists: true };
		const notApproved = (stillPlanning: boolean): AgentToolResult<PlanApprovalDetails> => ({
			content: [
				{
					type: "text",
					text: prompt.render(rpcPlanNotApprovedPrompt, {
						stillPlanning,
						title: normalizePlanTitle(resolvedTitle).title,
					}),
				},
			],
			details,
		});

		// Plan mode may have ended while the plan was read: no approval for a review that no longer applies.
		if (ended()) return notApproved(replanning());
		// scient(SA-PLAN-MODE): begin - Send full proposed plan markdown strictly before the approval select.
		this.#hooks?.onPlanProposed?.({ title: resolvedTitle, planFilePath, markdown: planContent });
		// scient(SA-PLAN-MODE): end

		// The approval previews the plan's first lines and closes when the tool call aborts (Stop) or plan mode ends.
		const lines = planContent.split("\n");
		const preview = lines.slice(0, PREVIEW_LINES).join("\n") + (lines.length > PREVIEW_LINES ? "\n…" : "");
		const review = new AbortController();
		this.#review = review;
		let choice: string | undefined;
		try {
			choice = await this.#requestApproval(
				{
					// scient(SA-PLAN-MODE): begin - Hosts that received the full proposal already display it.
					title: this.#hooks?.onPlanProposed
						? `Approve plan "${resolvedTitle}" and start implementation?`
						: `Approve plan "${resolvedTitle}" and start implementation?\n\n${preview}`,
					// scient(SA-PLAN-MODE): end
					options: [RPC_PLAN_APPROVE_OPTION, RPC_PLAN_REFINE_OPTION],
					planFilePath: resolvePlanFilePath(planFilePath, planFileOptions),
				},
				signal ? AbortSignal.any([signal, review.signal]) : review.signal,
			);
		} finally {
			if (this.#review === review) this.#review = undefined;
		}

		// An answer applies only to the plan mode it was asked in: leaving and re-entering replaces the state.
		if (ended()) return notApproved(replanning());
		// scient(SA-PLAN-MODE): begin - Trim host answers and support interactive Refine input and typed feedback.
		const trimmedChoice = choice?.trim();
		if (trimmedChoice === RPC_PLAN_APPROVE_OPTION) {
			// scient(SA-PLAN-MODE): end
			// The host may have edited the plan before approving: the agent executes the file as it is now.
			const approvedContent = (await readPlanFile(planFilePath, planFileOptions)) ?? planContent;
			// Plan mode may have ended or the call stopped during the read: the approval no longer applies.
			if (ended() || signal?.aborted) return notApproved(ended() ? replanning() : true);
			session.setPlanReferencePath(planFilePath);
			await this.#exit(planFilePath);
			session.markPlanReferenceSent();
			await autosaveApprovedPlan({
				settings: session.settings,
				cwd: session.sessionManager.getCwd(),
				title: resolvedTitle,
				planContent: approvedContent,
			}).catch(error => logger.warn("Failed to autosave approved plan", { error }));
			const text = prompt.render(planModeApprovedPrompt, {
				planFilePath,
				planContent: approvedContent,
				contextPreserved: true,
				tools: session.getEnabledToolNames(),
			});
			return { content: [{ type: "text", text }], details };
		}
		// scient(SA-PLAN-MODE): begin - Refine asks for change text; typed feedback reaches the model directly.
		if (this.#hooks) {
			let feedback: string | undefined;
			if (trimmedChoice === RPC_PLAN_REFINE_OPTION && this.#hooks.requestRefineFeedback) {
				const refineAbort = new AbortController();
				this.#review = refineAbort;
				try {
					feedback = (
						await this.#hooks.requestRefineFeedback(
							signal ? AbortSignal.any([signal, refineAbort.signal]) : refineAbort.signal,
						)
					)?.trim();
				} finally {
					if (this.#review === refineAbort) this.#review = undefined;
				}
				if (ended()) return notApproved(replanning());
			} else if (trimmedChoice && trimmedChoice !== RPC_PLAN_REFINE_OPTION) {
				feedback = trimmedChoice;
			}
			if (feedback) {
				if (state.planFilePath !== planFilePath) {
					session.setPlanModeState({ ...state, planFilePath });
					session.sessionManager.appendModeChange("plan", { planFilePath });
				}
				return {
					content: [{ type: "text", text: formatCustomPlanFeedback(feedback, resolvedTitle) }],
					details,
				};
			}
		}
		// scient(SA-PLAN-MODE): end

		// Anything else keeps planning on the plan just reviewed, and the agent waits for the user's feedback.
		if (state.planFilePath !== planFilePath) {
			session.setPlanModeState({ ...state, planFilePath });
			session.sessionManager.appendModeChange("plan", { planFilePath });
		}
		// scient(SA-PLAN-MODE): begin - A dismissed plan (not a stopped call) ends a loop: tell the host the agent waits.
		if (!signal?.aborted) this.#hooks?.onAwaitingUser?.();
		// scient(SA-PLAN-MODE): end
		session.awaitUserBeforePlanDecision();
		return notApproved(true);
	}
}
