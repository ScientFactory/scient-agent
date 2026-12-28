/**
 * Portable hooks (Agent Plugins 1.1.0 §7.3): the events, their input objects, their closed output
 * schemas and how successful results combine. One {@link PortableHooks} serves a root session and
 * every subagent it spawns, so `session_id` always names the root session (spec §7.3.3).
 *
 * A failed handler (it could not launch, exited nonzero, timed out, wrote too much or wrote
 * something its event does not define) is reported and contributes nothing: it never blocks the
 * user and never decides anything.
 */
import { logger, untilAborted, prompt } from "@oh-my-pi/pi-utils";
import { filterProcessEnv, stripGitRepoLocationEnv } from "@oh-my-pi/pi-utils/env";
import { hostEnv } from "@oh-my-pi/pi-utils/scient/host-env";
import type {
	PortableHookEvent,
	PortableHookHandler,
	PortableHookPlugin,
} from "../../discovery/agent-plugin-hooks-format";
import { buildNonInteractiveEnv } from "../../exec/non-interactive-env";
import { type HandlerOutcome, invokePortableHookHandler } from "./execute";
import hookContextTemplate from "./hook-context.md" with { type: "text" };
import stopContinuationTemplate from "./stop-continuation.md" with { type: "text" };
import toolDeniedTemplate from "./tool-denied.md" with { type: "text" };
import {
	type CompletedToolOutcome,
	completedProfileResult,
	type PortableToolProfile,
	pendingToolProfile,
} from "./tool-profiles";

export type { PortableHookEvent, PortableHookPlugin } from "../../discovery/agent-plugin-hooks-format";
export { PluginHookPromptDeniedError } from "./prompt-denied";
export { isPortableProfiledTool, type PortableProfiledTool, type PortableToolProfile } from "./tool-profiles";

/** Custom message type of hook-supplied context in the transcript. */
export const PORTABLE_HOOK_CONTEXT_MESSAGE_TYPE = "agent-plugin-hook-context";

/** One plugin's contribution: a context value, a denial reason or a continuation reason. */
export interface PortableHookContribution {
	/** The plugin's display name. */
	plugin: string;
	text: string;
}

/** Where one event occurrence happens. */
export interface PortableHookScope {
	/** Absolute client working directory of the agent when the event occurs. */
	cwd: string;
	/** Id of the session the event belongs to; used only when no root session is bound. */
	sessionId: string;
	/** Shows a diagnostic for a failed handler to the user. */
	report?: (message: string) => void;
	signal?: AbortSignal;
}

export interface PendingToolCall {
	toolUseId: string;
	toolName: string;
	/** The native input the call runs with if it proceeds unchanged. */
	toolInput: Record<string, unknown>;
	/** The tool, which declares its own profile. */
	tool?: unknown;
}

export interface CompletedToolCall extends PendingToolCall, CompletedToolOutcome {}

export interface PreToolUseOutcome {
	denials: PortableHookContribution[];
	/** Some handler returned `allow` and none denied. */
	allow: boolean;
}

export interface UserPromptSubmitOutcome {
	denials: PortableHookContribution[];
	contexts: PortableHookContribution[];
}

export interface PortableHooksOptions {
	/** Base handler environment; defaults to the environment the agent's bash tool gets. */
	env?: () => Record<string, string>;
	timeoutMs?: number;
	maxOutputBytes?: number;
}

/** SessionStart of one root session, until a main request carries its context. */
interface SessionStartRun {
	/** What each handler that ran to its end answered. */
	finished: Map<string, HandlerOutcome>;
	/** Settles when no request is running handlers. */
	tail: Promise<void>;
}

interface HandlerResult {
	plugin: PortableHookPlugin;
	value: Record<string, unknown>;
}

/** The host's and the user's environment, set up as for the agent's own `bash` commands. */
function handlerEnv(): Record<string, string> {
	const env = filterProcessEnv(hostEnv());
	stripGitRepoLocationEnv(env);
	return { ...env, ...buildNonInteractiveEnv() };
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function hasExactly(value: Record<string, unknown>, ...keys: string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const isContext = (value: Record<string, unknown>) =>
	hasExactly(value, "additional_context") && nonEmptyString(value.additional_context);
const isDeny = (value: Record<string, unknown>) =>
	hasExactly(value, "decision", "reason") && value.decision === "deny" && nonEmptyString(value.reason);

/** Whether `value` is a result the event's closed output schema allows (spec §7.3.4–§7.3.8). */
function validOutput(event: PortableHookEvent, value: Record<string, unknown>): boolean {
	switch (event) {
		case "SessionStart":
		case "PostToolUse":
			return isContext(value);
		case "UserPromptSubmit":
			return isContext(value) || isDeny(value);
		case "PreToolUse":
			return (hasExactly(value, "decision") && value.decision === "allow") || isDeny(value);
		case "Stop":
			return (
				hasExactly(value, "decision", "reason") && value.decision === "continue" && nonEmptyString(value.reason)
			);
	}
}

/** Renders hook-supplied context for the model, attributed to each plugin. */
export function formatPortableHookContext(event: PortableHookEvent, items: PortableHookContribution[]): string {
	return prompt.render(hookContextTemplate, { event, items }).trim();
}

/** The explanation a denied tool call returns to the agent, naming each plugin and its reason. */
export function formatPortableToolDenial(denials: PortableHookContribution[]): string {
	return prompt.render(toolDeniedTemplate, { denials }).trim();
}

/** The continuation context a Stop hook's reasons become. */
export function formatPortableStopContinuation(items: PortableHookContribution[]): string {
	return prompt.render(stopContinuationTemplate, { items }).trim();
}

/** The user-facing notice for a denied prompt, naming each plugin and its reason. */
export function formatPortablePromptDenial(denials: PortableHookContribution[]): string {
	return denials.map(denial => `Prompt blocked by plugin hook "${denial.plugin}": ${denial.text}`).join("\n");
}

/** What UserPromptSubmit decided for one request: refuse it, or let it through with context. */
export interface PortablePromptSubmitOutcome {
	/** The submitter's notice naming each plugin that refused the request and its reason. */
	denial?: string;
	/** Hidden context for the agent, delivered with the request. */
	context?: string;
}

export class PortableHooks {
	#plugins: readonly PortableHookPlugin[];
	readonly #options: PortableHooksOptions;
	#rootSessionId: (() => string | undefined) | undefined;
	/** Root sessions past SessionStart: its context, if any, joined their first main request. */
	readonly #started = new Set<string>();
	/** SessionStart runs whose context no main request carries yet, by root session. */
	readonly #starting = new Map<string, SessionStartRun>();
	/** Root sessions known to be new: a SessionStart still applies though they hold messages (a fork). */
	readonly #fresh = new Set<string>();
	/** Allows still valid for one pending call, keyed by `tool_use_id`, with the input they were given for. */
	readonly #allowed = new Map<string, string>();
	/** Failure diagnostics already shown, so a broken handler does not flood the user. */
	readonly #reported: Set<string>;

	/** `spawner`: the hooks of the session that spawned this one, which reports the same root session. */
	constructor(plugins: readonly PortableHookPlugin[], options: PortableHooksOptions = {}, spawner?: PortableHooks) {
		this.#plugins = plugins;
		this.#options = options;
		this.#reported = spawner ? spawner.#reported : new Set();
		if (spawner) this.#rootSessionId = () => spawner.#rootSessionId?.();
	}

	/**
	 * The hooks for a session spawned now: those this one runs, whatever either of them switches to
	 * later, reporting the same root session.
	 */
	forSpawned(): PortableHooks {
		return new PortableHooks(this.#plugins, this.#options, this);
	}

	get plugins(): readonly PortableHookPlugin[] {
		return this.#plugins;
	}

	/** Runs `plugins` from the next event on; an event already running keeps the handlers it started. */
	replacePlugins(plugins: readonly PortableHookPlugin[]): void {
		this.#plugins = plugins;
	}

	/** Whether any enabled plugin has a handler for `event`. */
	handles(event: PortableHookEvent): boolean {
		return this.#plugins.some(plugin => (plugin.handlers[event]?.length ?? 0) > 0);
	}

	/** The root session's id now, once one is bound. */
	get rootSessionId(): string | undefined {
		return this.#rootSessionId?.();
	}

	/** Binds the root session whose live id every invocation reports as `session_id`. */
	bindRootSession(sessionId: () => string): void {
		this.#rootSessionId = sessionId;
	}

	/** Records that `sessionId` was created as a new root session in this process. */
	markNewRootSession(sessionId: string): void {
		this.#fresh.add(sessionId);
	}

	/** Whether the root session has yet to pass SessionStart, which its first model request does. */
	sessionStartPending(scope: PortableHookScope): boolean {
		return !this.#started.has(this.#sessionId(scope));
	}

	/**
	 * Runs SessionStart for a new root session before its first model request and returns the context
	 * that request must carry. `isNew` is whether the session held no conversation when the request was
	 * prepared; a resumed session with the same id does not qualify (spec §7.3.4).
	 *
	 * Each handler runs to its end once. A request abandoned meanwhile stops only the handlers still
	 * running; the next request runs those and carries every result. A `side` request (`/btw` before any
	 * main request) needs the context too, and leaves it for the first main request, whose history
	 * does not hold the side one.
	 */
	async sessionStart(scope: PortableHookScope, isNew: boolean, side = false): Promise<PortableHookContribution[]> {
		const sessionId = this.#sessionId(scope);
		if (this.#started.has(sessionId)) return [];
		let run = this.#starting.get(sessionId);
		if (!run) {
			if (!isNew && !this.#fresh.has(sessionId)) {
				this.#started.add(sessionId);
				return [];
			}
			run = { finished: new Map(), tail: Promise.resolve() };
			this.#starting.set(sessionId, run);
		}
		const earlier = run.tail;
		const { promise, resolve } = Promise.withResolvers<void>();
		run.tail = Promise.all([earlier, promise]).then(() => {});
		let results: HandlerResult[];
		try {
			await untilAborted(scope.signal, earlier).catch(() => {});
			if (scope.signal?.aborted) return [];
			if (this.#started.has(sessionId)) return [];
			results = await this.#invoke("SessionStart", {}, scope, run.finished);
		} finally {
			resolve();
		}
		// Abandoned: no request carries the context yet.
		if (scope.signal?.aborted) return [];
		if (!side) {
			this.#started.add(sessionId);
			this.#starting.delete(sessionId);
			this.#fresh.delete(sessionId);
		}
		return results.map(({ plugin, value }) => ({
			plugin: plugin.displayName,
			text: String(value.additional_context),
		}));
	}

	async userPromptSubmit(promptText: string, scope: PortableHookScope): Promise<UserPromptSubmitOutcome> {
		const results = await this.#invoke("UserPromptSubmit", { prompt: promptText }, scope);
		const denials: PortableHookContribution[] = [];
		const contexts: PortableHookContribution[] = [];
		for (const { plugin, value } of results) {
			if (value.decision === "deny") denials.push({ plugin: plugin.displayName, text: String(value.reason) });
			else contexts.push({ plugin: plugin.displayName, text: String(value.additional_context) });
		}
		// A denied request delivers none of its context (spec §7.3.5).
		return denials.length > 0 ? { denials, contexts: [] } : { denials, contexts };
	}

	async preToolUse(call: PendingToolCall, scope: PortableHookScope): Promise<PreToolUseOutcome> {
		this.#allowed.delete(call.toolUseId);
		const profile = pendingToolProfile(call.tool, call.toolInput);
		const results = await this.#invoke(
			"PreToolUse",
			{
				tool_use_id: call.toolUseId,
				tool_name: call.toolName,
				tool_input: call.toolInput,
				...(profile ? { tool_profile: profile } : {}),
			},
			scope,
		);
		const denials = results
			.filter(({ value }) => value.decision === "deny")
			.map(({ plugin, value }) => ({ plugin: plugin.displayName, text: String(value.reason) }));
		const allow = denials.length === 0 && results.some(({ value }) => value.decision === "allow");
		if (allow) this.#allowed.set(call.toolUseId, JSON.stringify(call.toolInput));
		return { denials, allow };
	}

	/**
	 * Whether a PreToolUse `allow` covers this call as it is about to run: the same call, with the
	 * same input the hooks saw. An amended call loses the allow (spec §7.3.6). Consumes the allow.
	 */
	consumeAllow(toolUseId: string, inputs: readonly unknown[]): boolean {
		const allowed = this.#allowed.get(toolUseId);
		if (allowed === undefined) return false;
		this.#allowed.delete(toolUseId);
		// The call's raw and secret-masked forms describe the same input; the hooks saw one of them.
		return inputs.some(input => JSON.stringify(input) === allowed);
	}

	async postToolUse(call: CompletedToolCall, scope: PortableHookScope): Promise<PortableHookContribution[]> {
		this.#allowed.delete(call.toolUseId);
		const profile = pendingToolProfile(call.tool, call.toolInput);
		const result = profile ? completedProfileResult(profile, call) : undefined;
		const results = await this.#invoke(
			"PostToolUse",
			{
				tool_use_id: call.toolUseId,
				tool_name: call.toolName,
				tool_input: call.toolInput,
				tool_result: { content: call.content, details: call.details ?? null, isError: call.isError },
				...(profile && result ? { tool_profile: { ...profile, result } satisfies ProfileWithResult } : {}),
			},
			scope,
		);
		return results.map(({ plugin, value }) => ({
			plugin: plugin.displayName,
			text: String(value.additional_context),
		}));
	}

	/** Runs Stop; a nonempty answer asks for one continuation carrying every reason (spec §7.3.8). */
	async stop(continuationActive: boolean, scope: PortableHookScope): Promise<PortableHookContribution[]> {
		const results = await this.#invoke("Stop", { continuation_active: continuationActive }, scope);
		return results.map(({ plugin, value }) => ({ plugin: plugin.displayName, text: String(value.reason) }));
	}

	#sessionId(scope: PortableHookScope): string {
		return this.#rootSessionId?.() ?? scope.sessionId;
	}

	/**
	 * Invokes every handler for `event` concurrently with one input; returns the valid results. A handler
	 * with an outcome in `finished` is not run again, and those that end before an abort are added to it.
	 */
	async #invoke(
		event: PortableHookEvent,
		fields: Record<string, unknown>,
		scope: PortableHookScope,
		finished?: Map<string, HandlerOutcome>,
	): Promise<HandlerResult[]> {
		const jobs: Array<{ plugin: PortableHookPlugin; handler: PortableHookHandler }> = [];
		for (const plugin of this.#plugins) {
			for (const handler of plugin.handlers[event] ?? []) jobs.push({ plugin, handler });
		}
		if (jobs.length === 0) return [];
		const input = { hook_event_name: event, session_id: this.#sessionId(scope), cwd: scope.cwd, ...fields };
		const env = (this.#options.env ?? handlerEnv)();
		const outcomes = await Promise.all(
			jobs.map(async ({ plugin, handler }) => {
				// The plugin's position of the handler, not its object: a refresh reads the same plugin anew.
				const key = `${plugin.root}\0${plugin.handlers[event]?.indexOf(handler)}\0${JSON.stringify([handler.command, handler.args])}`;
				const known = finished?.get(key);
				if (known) return known;
				const outcome = await invokePortableHookHandler(plugin, handler, input, {
					env,
					timeoutMs: this.#options.timeoutMs,
					maxOutputBytes: this.#options.maxOutputBytes,
					signal: scope.signal,
				}).catch((error: unknown): HandlerOutcome => ({ kind: "failure", message: String(error) }));
				if (outcome.kind !== "failure" || !scope.signal?.aborted) finished?.set(key, outcome);
				return outcome;
			}),
		);
		const results: HandlerResult[] = [];
		outcomes.forEach((outcome, index) => {
			const { plugin, handler } = jobs[index];
			if (outcome.kind === "none") return;
			if (outcome.kind === "result" && validOutput(event, outcome.value)) {
				results.push({ plugin, value: outcome.value });
				return;
			}
			if (outcome.kind === "failure") this.#reportFailure(event, plugin, handler, outcome, scope);
			else
				this.#reportFailure(
					event,
					plugin,
					handler,
					{ message: "returned a result this event does not define" },
					scope,
				);
		});
		return results;
	}

	#reportFailure(
		event: PortableHookEvent,
		plugin: PortableHookPlugin,
		handler: PortableHookHandler,
		failure: { message: string; detail?: string },
		scope: PortableHookScope,
	): void {
		const { message, detail } = failure;
		logger.warn("Plugin hook failed", {
			plugin: plugin.name,
			event,
			command: handler.command,
			error: message,
			detail,
		});
		if (scope.signal?.aborted) return;
		const notice = `Plugin hook "${plugin.displayName}" (${event}) failed and was ignored: ${message}${detail ? `: ${detail}` : ""}`;
		// Once per kind of failure: what the handler printed differs from run to run.
		const key = `${plugin.name}\0${event}\0${handler.command}\0${message}`;
		if (this.#reported.has(key)) return;
		this.#reported.add(key);
		scope.report?.(notice);
	}
}

type ProfileWithResult = PortableToolProfile & { result: Record<string, unknown> };
