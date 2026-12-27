/**
 * A request a plugin's UserPromptSubmit hook refuses reaches the person who sent it: print mode writes the
 * plugin's reason to stderr and exits 1, interactive mode shows the reason and gives the draft back, and a
 * collab host answers the guest with the reason.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { PluginHookPromptDeniedError } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/index";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { replaceDraft } from "@oh-my-pi/pi-coding-agent/scient/draft-attachments";
import { createInputContext, submitDraft } from "../helpers/tcodingagen16";
import { installInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { waitFor } from "../collab/helpers/throttled-host";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { useModeHarness } from "../helpers/tcodingagen19";
import { type CapturedStdio, captureStdio, fakePrintSession } from "../helpers/ucodingagen17";
import { hookRunner, InProcessHooks, settle } from "./helpers/hook-session";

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

		describe("on Enter while idle", () => {
			const harness = useModeHarness({ terminal: { columns: 120, rows: 32 } });
			const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
			const draft = {
				text: "deploy with key sk-123 [Image #1]",
				richText: ["deploy with key sk-123 ", { type: "image" as const, n: 1 }],
				images: [image],
				imageLinks: ["C:/shots/key.png"],
			};

			it("shows the reason and gives the draft back once, attachments included", async () => {
				const { mode, session } = harness;
				vi.spyOn(session, "prompt").mockRejectedValue(new PluginHookPromptDeniedError(REASON));
				const showError = vi.spyOn(mode, "showError").mockReturnValue(undefined);
				const input = mode.startPendingSubmission(draft);
				expect(mode.composer.text()).toBe("");
				await submitInteractiveInput(mode, session, input);
				expect(showError).toHaveBeenCalledTimes(1);
				expect(showError).toHaveBeenCalledWith(REASON);
				expect(mode.composer.richText()).toMatchObject(draft.richText);
				expect(mode.composer.pendingImages).toEqual([image]);
				expect(mode.composer.pendingImageLinks).toEqual(["C:/shots/key.png"]);
				expect(mode.optimisticUserMessageSignature).toBeUndefined();
			});

			it("keeps what was typed while the hook decided", async () => {
				const { mode, session } = harness;
				vi.spyOn(mode, "showError").mockReturnValue(undefined);
				vi.spyOn(session, "prompt").mockImplementation(async () => {
					mode.composer.setDraft("typed meanwhile");
					throw new PluginHookPromptDeniedError(REASON);
				});
				await submitInteractiveInput(mode, session, mode.startPendingSubmission({ text: "refused" }));
				expect(mode.composer.text()).toBe("refused\n\ntyped meanwhile");
			});

			it("gives audio back with its marker, after a newer draft's own", async () => {
				const { mode, session } = harness;
				vi.spyOn(mode, "showError").mockReturnValue(undefined);
				const audio = (data: string): AudioContent => ({ type: "audio", mimeType: "audio/wav", data });
				const spoken = {
					text: "transcribe",
					richText: [
						"transcribe ",
						{ type: "audio" as const, n: 1 },
						" beside ",
						{ type: "image" as const, n: 1 },
					],
					images: [image],
					audios: [audio("Zmlyc3Q=")],
				};
				vi.spyOn(session, "prompt").mockRejectedValueOnce(new PluginHookPromptDeniedError(REASON));
				await submitInteractiveInput(mode, session, mode.startPendingSubmission(spoken));
				expect(mode.composer.richText()).toMatchObject(spoken.richText);
				expect(mode.composer.pendingAudios).toEqual(spoken.audios);
				expect(mode.composer.pendingImages).toEqual([image]);

				mode.composer.setDraft("");
				vi.spyOn(session, "prompt").mockImplementationOnce(async () => {
					replaceDraft(mode.composer, ["newer ", { type: "audio", n: 1 }], { audios: [audio("bmV3ZXI=")] });
					throw new PluginHookPromptDeniedError(REASON);
				});
				await submitInteractiveInput(mode, session, mode.startPendingSubmission(spoken));
				// Slots follow the newer draft's; the restored text comes first, each marker on its own slot.
				expect(mode.composer.pendingAudios).toEqual([audio("bmV3ZXI="), audio("Zmlyc3Q=")]);
				const markers = mode.composer.richText().filter(part => typeof part !== "string" && "type" in part);
				expect(markers).toMatchObject([
					{ type: "audio", n: 2 },
					{ type: "image", n: 1 },
					{ type: "audio", n: 1 },
				]);
			});
		});

		describe("for a batch a real session refuses", () => {
			const clip = (data: string): AudioContent => ({ type: "audio", mimeType: "audio/wav", data });
			const mock = createMockModel({ handler: () => ({ content: ["done"] }) });
			let hooks: InProcessHooks;
			const harness = useModeHarness({
				terminal: { columns: 120, rows: 32 },
				agent: { streamFn: mock.stream },
				setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
				session: env => {
					hooks = new InProcessHooks();
					return { extensionRunner: hookRunner({ hooks, ...env }), sideStreamFn: mock.stream };
				},
			});
			const batch = {
				text: "transcribe",
				richText: ["transcribe ", { type: "audio" as const, n: 1 }],
				audios: [clip("Zmlyc3Q=")],
				followUps: ["then use key sk-123"],
			};
			/** Sends the batch as Enter does; `meanwhile` runs while the hook decides about its follow-up. */
			async function refuse(meanwhile: () => void) {
				const { mode, session } = harness;
				const showError = vi.spyOn(mode, "showError").mockReturnValue(undefined);
				hooks.onPrompt = text => {
					if (!text.includes("sk-123")) return undefined;
					meanwhile();
					return { deny: REASON };
				};
				await submitInteractiveInput(mode, session, mode.startPendingSubmission(batch));
				await session.waitForIdle();
				await settle();
				expect(showError).toHaveBeenCalledWith(expect.stringContaining(REASON));
				expect(mock.calls).toHaveLength(0);
				return mode.composer;
			}

			it("gives text, audio and follow-up back once into an empty editor", async () => {
				const composer = await refuse(() => {});
				expect(composer.text().match(/transcribe/g)).toHaveLength(1);
				expect(composer.text().match(/then use key sk-123/g)).toHaveLength(1);
				expect(composer.pendingAudios).toEqual(batch.audios);
			});

			it("gives them back once ahead of a newer draft, each marker on its own attachment", async () => {
				const composer = await refuse(() =>
					replaceDraft(harness.mode.composer, ["newer ", { type: "audio", n: 1 }], { audios: [clip("bmV3ZXI=")] }),
				);
				const text = composer.text();
				for (const part of ["transcribe", "then use key sk-123", "newer"]) expect(text.split(part)).toHaveLength(2);
				expect(text.indexOf("transcribe")).toBeLessThan(text.indexOf("then use key sk-123"));
				expect(text.indexOf("then use key sk-123")).toBeLessThan(text.indexOf("newer"));
				expect(composer.pendingAudios).toEqual([clip("bmV3ZXI="), clip("Zmlyc3Q=")]);
				const markers = composer.richText().filter(part => typeof part !== "string" && "type" in part);
				expect(markers).toMatchObject([
					{ type: "audio", n: 2 },
					{ type: "audio", n: 1 },
				]);
			});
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
