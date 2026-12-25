/**
 * A request a plugin's UserPromptSubmit hook refuses reaches the person who sent it: print mode writes the
 * plugin's reason to stderr and exits 1, interactive mode shows the reason and gives the draft back, and a
 * collab host answers the guest with the reason.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { PluginHookPromptDeniedError } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/index";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { createInputContext, submitDraft } from "../helpers/tcodingagen16";
import { installInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { waitFor } from "../collab/helpers/throttled-host";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { type CapturedStdio, captureStdio, fakePrintSession } from "../helpers/ucodingagen17";

const REASON = "Blocked by policy plugin: no secrets in prompts";

describe("a request a plugin hook refused", () => {
	describe("in print mode", () => {
		let stdio: CapturedStdio;
		beforeEach(() => {
			stdio = captureStdio();
		});
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it("writes the plugin's reason to stderr and exits 1", async () => {
			const prompt = vi.fn(async (_text: string) => {
				throw new PluginHookPromptDeniedError(REASON);
			});
			const session = fakePrintSession({ prompt });

			expect(await runPrintMode(session, { mode: "text", initialMessage: "deploy with key sk-123" })).toBe(1);
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(stdio.err()).toContain(REASON);
			expect(stdio.out()).not.toContain(REASON);
		});

		it("still sends the later messages and fails the run", async () => {
			const prompt = vi.fn(async (text: string) => {
				if (text.includes("sk-")) throw new PluginHookPromptDeniedError(REASON);
			});
			const session = fakePrintSession({ prompt });

			expect(
				await runPrintMode(session, { mode: "text", initialMessage: "use sk-123", messages: ["summarize"] }),
			).toBe(1);
			expect(prompt.mock.calls.map(call => call[0])).toEqual(["use sk-123", "summarize"]);
		});
	});

	describe("in interactive mode", () => {
		it("shows the plugin's reason and gives the draft back", async () => {
			const t = createInputContext();
			t.session.prompt.mockRejectedValueOnce(new PluginHookPromptDeniedError(REASON));
			const controller = new InputController(t.ctx);
			controller.setupEditorSubmitHandler();

			submitDraft(t.editor, "deploy with key sk-123");
			await controller.waitForSubmissionDispatches();

			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.ctx.showError).toHaveBeenCalledWith(REASON);
			expect(t.editor.expandedText()).toBe("deploy with key sk-123");
		});

		it("queues Ctrl+Enter behind a prompt a hook is judging instead of failing as busy", async () => {
			const t = createInputContext({ session: { isStreaming: false, isJudgingPrompt: true } });
			t.editor.setText("and then this");
			await new InputController(t.ctx).handleFollowUp();

			expect(t.session.prompt).toHaveBeenCalledTimes(1);
			expect(t.session.prompt.mock.calls[0]?.[0]).toBe("and then this");
			expect(t.session.prompt.mock.calls[0]?.[1]?.streamingBehavior).toBe("followUp");
			expect(t.ctx.showError).not.toHaveBeenCalled();
		});
	});

	describe("from a collab guest", () => {
		afterEach(cleanupCollab);

		it("answers that guest with the plugin's reason", async () => {
			installInMemoryRelay();
			const { ctx } = hostFixture();
			ctx.session.promptCustomMessage = async () => {
				throw new PluginHookPromptDeniedError(REASON);
			};
			const guest = (await startHost(ctx)).join("writer", true);
			await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "never welcomed");

			guest.socket.send({ t: "prompt", text: "deploy with key sk-123" });
			await waitFor(() => guest.frames.some(frame => frame.t === "error"), "the guest never heard of the refusal");
			expect(guest.frames.filter(frame => frame.t === "error")).toEqual([{ t: "error", message: REASON }]);
		});
	});
});
