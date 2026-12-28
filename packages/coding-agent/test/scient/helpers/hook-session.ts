/**
 * A real session whose portable plugin hooks answer in process, so a test decides exactly when each
 * hook and each model reply finishes instead of waiting fixed times for processes.
 */
import * as path from "node:path";
import {
	Agent,
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	type ToolCallContext,
} from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PortableHookEvent } from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-hooks-format";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { PortableHooks } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/index";
import { PluginHookPromptDeniedError } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/prompt-denied";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { auditRequest, auditStored, settleAudit } from "./judged-text";

/** The judging part of a session, for a route under test with a stand-in session: refuses `SECRET-PLAN`. */
export function standInJudge() {
	const seen: string[] = [];
	return {
		judgesSubmissions: true,
		seen,
		async judgeSubmission(text: string) {
			seen.push(text);
			if (text.includes("SECRET-PLAN")) throw new PluginHookPromptDeniedError("Keep plans out.");
			return { text, context: "Mind the budget." };
		},
	};
}

type Verdict = { deny: string } | { context: string } | undefined;

export interface ToolHookCall {
	event: "PreToolUse" | "PostToolUse";
	id: string;
	tool: string;
	input: unknown;
}

const contribution = (text: string) => ({ plugin: "gate plugin", text });

/** Portable hooks that answer in process. */
export class InProcessHooks extends PortableHooks {
	/** Every request UserPromptSubmit saw, in order. */
	readonly prompts: string[] = [];
	readonly tools: ToolHookCall[] = [];
	/** Decides one request; may wait for a gate. */
	onPrompt: (text: string) => Verdict | Promise<Verdict> = () => undefined;
	onTool: (call: ToolHookCall) => Verdict | Promise<Verdict> = () => undefined;

	constructor(events: readonly PortableHookEvent[] = ["UserPromptSubmit"]) {
		const handlers = Object.fromEntries(events.map(event => [event, [{ command: "never-run", args: [] }]]));
		super([{ name: "gate", displayName: "gate plugin", root: "", data: "", handlers }]);
	}

	override async userPromptSubmit(text: string) {
		this.prompts.push(text);
		const verdict = await this.onPrompt(text);
		return {
			denials: verdict && "deny" in verdict ? [contribution(verdict.deny)] : [],
			contexts: verdict && "context" in verdict ? [contribution(verdict.context)] : [],
		};
	}

	override async preToolUse(call: Parameters<PortableHooks["preToolUse"]>[0]) {
		const seen: ToolHookCall = {
			event: "PreToolUse",
			id: call.toolUseId,
			tool: call.toolName,
			input: call.toolInput,
		};
		this.tools.push(seen);
		const verdict = await this.onTool(seen);
		return { denials: verdict && "deny" in verdict ? [contribution(verdict.deny)] : [], allow: false };
	}

	override async postToolUse(call: Parameters<PortableHooks["postToolUse"]>[0]) {
		this.tools.push({ event: "PostToolUse", id: call.toolUseId, tool: call.toolName, input: call.toolInput });
		return [];
	}
}

export interface HookSession {
	session: AgentSession;
	runner: ExtensionRunner;
	hooks: InProcessHooks;
	mock: MockModel;
	/** The messages of model call `index`, as text. */
	request(index: number): string;
	/** Whether any model call, main or side, carried `text`. */
	reachedModel(text: string): boolean;
	/** Where the last request holds each text. */
	positions(...texts: string[]): number[];
}

/** An extension runner carrying `hooks`, for a session a test builds itself. */
export function hookRunner(options: {
	hooks: PortableHooks;
	dir: string;
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
	kind?: "main" | "sub";
}): ExtensionRunner {
	const kind = options.kind ?? "main";
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		options.dir,
		options.sessionManager,
		options.modelRegistry,
		undefined,
		undefined,
		undefined,
		undefined,
		Object.freeze({ kind, id: kind === "sub" ? "0-Task" : "Main", name: "main", depth: 0 }),
	);
	runner.setPortableHooks(options.hooks);
	return runner;
}

/** Creates sessions in one temp folder; `dispose` ends them all. */
export class HookSessions {
	readonly #temp = TempDir.createSync("hook-session-");
	readonly #open: AgentSession[] = [];
	readonly #audits: (() => void)[] = [];
	#auth: AuthStorage | undefined;

	get dir(): string {
		return this.#temp.path();
	}

	async create(
		options: {
			hooks?: InProcessHooks;
			/** Answers model calls; may wait for a gate. */
			reply?: (index: number, context: Context) => MockResponse | Promise<MockResponse>;
			tools?: (runner: ExtensionRunner) => AgentTool[];
			messages?: AgentMessage[];
			kind?: "main" | "sub";
			persist?: boolean;
			/**
			 * `null`: the host gives its tools no context; `"own"`: one without the loop's part.
			 * By default they get one like `createAgentSession`'s.
			 */
			toolContext?: null | "own";
			config?: Partial<AgentSessionConfig>;
		} = {},
	): Promise<HookSession> {
		this.#auth ??= await AuthStorage.create(path.join(this.dir, "auth.db"));
		this.#auth.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(this.#auth);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const kind = options.kind ?? "main";
		const hooks = options.hooks ?? new InProcessHooks();
		const manager = options.persist
			? SessionManager.create(this.dir, path.join(this.dir, "sessions"))
			: SessionManager.inMemory(this.dir);
		const runner = hookRunner({ hooks, dir: this.dir, sessionManager: manager, modelRegistry, kind });
		let index = 0;
		const judges = () => runner.portableHooks?.handles("UserPromptSubmit") === true;
		const mock = createMockModel({
			handler: context => {
				if (judges()) auditRequest(context.messages);
				return options.reply?.(index++, context) ?? { content: ["done"] };
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"tools.approvalMode": "yolo",
		});
		const toolContext = (toolCall?: ToolCallContext) =>
			({
				isIdle: () => true,
				hasQueuedMessages: () => false,
				abort: () => {},
				settings,
				...(options.toolContext === "own" ? {} : { toolCall }),
			}) as unknown as AgentToolContext;
		const agent = new Agent({
			getToolContext: options.toolContext === null ? undefined : toolContext,
			initialState: { model, systemPrompt: ["Test"], tools: options.tools?.(runner) ?? [], messages: [] },
			streamFn: mock.stream,
			convertToLlm: messages => convertToLlm(messages, model),
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			extensionRunner: runner,
			agentKind: kind,
			// Side turns use a stream of their own: without this they would reach the real provider.
			sideStreamFn: mock.stream,
			...options.config,
		});
		this.#open.push(session);
		this.#audits.push(() => {
			if (judges()) auditStored(manager.buildSessionContext().messages);
		});
		const request = (call: number) => JSON.stringify(mock.calls[call]?.context.messages ?? []);
		return {
			session,
			runner,
			hooks,
			mock,
			request,
			reachedModel: text => mock.calls.some((_, call) => request(call).includes(text)),
			positions: (...texts) => texts.map(text => request(mock.calls.length - 1).indexOf(text)),
		};
	}

	/** Also fails the test when user text no hook let through reached a model or a session. */
	async dispose(): Promise<void> {
		for (const audit of this.#audits.splice(0)) audit();
		for (const session of this.#open.splice(0)) await session.dispose();
		this.#auth?.close();
		this.#temp.removeSync();
		settleAudit();
	}
}

/** Lets everything already due run: microtasks, immediates and due timers, several times over. */
export async function settle(rounds = 20): Promise<void> {
	for (let i = 0; i < rounds; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

/** Waits until `condition` holds. */
export async function until(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await Bun.sleep(5);
	}
}
