import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { RpcPromptResults } from "../../src/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "../../src/modes/rpc/rpc-types";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { recordUsageReset, usageLimitStatus, usageResetAt } from "../../src/scient/usage-reset";

const MOCK_API_SOURCE = "scient-usage-reset-test";

async function flushFrames(): Promise<void> {
	for (let hop = 0; hop < 2; hop++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

describe("prompt_result reset time of a usage limit", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("scient-usage-reset-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		unregisterCustomApis(MOCK_API_SOURCE);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** Runs one RPC prompt whose every request fails with `failure`, and returns its prompt_result. */
	async function promptResultFor(failure: string): Promise<RpcPromptResultFrame> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled Anthropic test model");
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		const mock = createMockModel({ handler: () => ({ throw: failure }) });
		const agent = new Agent({
			getApiKey: requested => `${requested.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requested, context, options) => mock.stream(requested, context, options),
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.modelFallback": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });

		const frames: RpcPromptResultFrame[] = [];
		const results = new RpcPromptResults(session, frame => frames.push(frame));
		session.subscribe(event => results.observe(event));
		const ticket = results.begin("req");
		await session.prompt("hit the usage limit");
		await session.waitForIdle();
		results.settle(ticket);
		await flushFrames();
		expect(frames).toHaveLength(1);
		return frames[0];
	}

	it("carries the reset the provider stated", async () => {
		const before = Date.now();
		const frame = await promptResultFor("429 Usage limit reached for 5 hour. retry-after-ms=3600000");
		const after = Date.now();

		expect(frame.status).toBe("error");
		expect(frame.error?.resetAt).toBeGreaterThanOrEqual(before + 3_600_000);
		expect(frame.error?.resetAt).toBeLessThanOrEqual(after + 3_600_000);
	});

	it("reports a long-wait usage limit that came without an HTTP status as a 429 with its reset", async () => {
		// The text of a real failure: the wait exceeds retry.maxDelayMs, so recovery gives up at once
		// ("Provider requested 119172000ms wait, exceeds retry.maxDelayMs"). The mock transport, like
		// some real ones, attaches no HTTP status to the failed message.
		const before = Date.now();
		const frame = await promptResultFor(
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=119172000',
		);
		const after = Date.now();

		expect(frame.status).toBe("error");
		expect(frame.error?.httpStatus).toBe(429);
		expect(frame.error?.kinds).toContain("usage-limit");
		expect(frame.error?.resetAt).toBeGreaterThanOrEqual(before + 119_172_000);
		expect(frame.error?.resetAt).toBeLessThanOrEqual(after + 119_172_000);
	});

	it("leaves the reset out when the provider gave no time", async () => {
		const frame = await promptResultFor("429 quota exceeded for this account");

		expect(frame.status).toBe("error");
		expect(frame.error).toBeDefined();
		expect(frame.error).not.toHaveProperty("resetAt");
	});
});

// Oh My Pi's `TurnRecovery.usageLimitResetAt` reads the reset from the merged block when the error
// gave a delay, else from the usage report, and keeps an unexpired reset its own recovery recorded
// before. Both cases below differ from it, and a host shows the time.
describe("reset time where Oh My Pi's own differs", () => {
	const now = 1_800_000_000_000;
	const failure = (errorMessage: string) =>
		({ provider: "scient-reset", model: "m", timestamp: now, errorMessage }) as Parameters<
			typeof recordUsageReset
		>[0];

	it("keeps a provider-stated block recorded elsewhere, such as by another session, when this failure gave no time", () => {
		const message = failure("usage limit, no time");
		recordUsageReset(
			message,
			undefined,
			{ switched: false, priorBlockedUntilMs: now + 3_600_000, priorBlockedUntilTimed: true },
			now,
		);
		expect(usageResetAt(message)).toBe(now + 3_600_000);
	});

	it("reports the stated delay, not a longer guessed block it merged with", () => {
		const message = failure("usage limit, retry in 5 minutes");
		recordUsageReset(
			message,
			300_000,
			{
				switched: false,
				requestedBlockedUntilMs: now + 300_000,
				blockedUntilMs: now + 1_800_000,
				priorBlockedUntilMs: now + 1_800_000,
				priorBlockedUntilTimed: false,
			},
			now,
		);
		expect(usageResetAt(message)).toBe(now + 300_000);
	});
});

describe("prompt_result status of a usage limit", () => {
	it("never replaces a status the provider sent", () => {
		const usageLimit = AIError.create(AIError.Flag.UsageLimit);
		expect(usageLimitStatus(usageLimit, 402)).toBeUndefined();
		expect(usageLimitStatus(AIError.create(AIError.Flag.Transient), undefined)).toBeUndefined();
	});
});
