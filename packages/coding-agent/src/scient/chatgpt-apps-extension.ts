/**
 * A host that wants Scient Agent to use the person's ChatGPT apps sets SCIENT_AGENT_CHATGPT_APPS
 * to a comma-separated list: `all` for every app the ChatGPT sign-in has connected, an app id to
 * name one, and `-<id>` to leave one out (an app the host already reaches another way). At
 * session start the agent lists the connected apps in the background and registers the chosen
 * ones' tools as discoverable tools when the list arrives, or before the first prompt, which waits
 * for it briefly; an app the account has not connected is skipped. Without the variable, nothing changes.
 */
import { createHash } from "node:crypto";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { ExtensionAPI, ExtensionFactory } from "../extensibility/extensions";
import { MCP_DISCOVERY_TURN_WAIT_MS } from "../session/agent-session";
import { type ChatGptApp, ChatGptAppsClient, type ChatGptToolResult, chatGptAppConnectUrl } from "./chatgpt-apps";

export interface ChatGptAppsPolicy {
	readonly all: boolean;
	readonly include: readonly string[];
	readonly exclude: readonly string[];
}

const APP_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The apps the host asked for, or undefined when it asked for none. */
export function requestedChatGptApps(env: NodeJS.ProcessEnv = process.env): ChatGptAppsPolicy | undefined {
	const include = new Set<string>();
	const exclude = new Set<string>();
	let all = false;
	for (const raw of (env.SCIENT_AGENT_CHATGPT_APPS ?? "").split(",")) {
		const token = raw.trim();
		if (token === "all") all = true;
		else if (token.startsWith("-") && APP_ID.test(token.slice(1))) exclude.add(token.slice(1));
		else if (APP_ID.test(token)) include.add(token);
	}
	if (!all && include.size === 0) return undefined;
	return { all, include: [...include].sort(), exclude: [...exclude].sort() };
}

export function chosenByPolicy(policy: ChatGptAppsPolicy, id: string): boolean {
	return !policy.exclude.includes(id) && (policy.all || policy.include.includes(id));
}

/**
 * The tool's model-facing name: `gmail.search_emails` becomes `chatgpt__gmail__search_emails`. The
 * `chatgpt__` prefix keeps it apart from a host connector for the same service, whichever registers
 * first, so a call never goes through the other account.
 */
export function chatGptToolName(app: ChatGptApp, remoteName: string): string {
	const dot = remoteName.indexOf(".");
	const prefix = dot > 0 ? remoteName.slice(0, dot) : app.name;
	const rest = dot > 0 ? remoteName.slice(dot + 1) : remoteName;
	const clean = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_");
	const name = `chatgpt__${clean(prefix).toLowerCase()}__${clean(rest)}`;
	if (name.length <= 64) return name;
	const digest = createHash("sha256").update(`${app.id}\0${remoteName}`).digest("hex").slice(0, 8);
	return `${name.slice(0, 55)}_${digest}`;
}

/** Codex marks a call an app could not make because its link to the service needs signing in again. */
function needsReconnect(result: ChatGptToolResult): boolean {
	const meta = result._meta as Record<string, unknown> | undefined;
	const failure = meta?.connector_auth_failure as Record<string, unknown> | undefined;
	return failure?.is_auth_failure === true;
}

function modelContent(app: ChatGptApp, result: ChatGptToolResult) {
	if (needsReconnect(result))
		throw new Error(
			`${app.name} needs to be connected again in ChatGPT. The person can reconnect it at ${chatGptAppConnectUrl(app)}.`,
		);
	const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
	for (const part of result.content) {
		if (part.type === "text" && typeof part.text === "string") content.push({ type: "text", text: part.text });
		else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string")
			content.push({ type: "image", data: part.data, mimeType: part.mimeType });
		else content.push({ type: "text", text: JSON.stringify(part) });
	}
	// ChatGPT's apps put their data in structured content and only a summary in the text, so the
	// model gets both, unless a text part already repeats the structured payload.
	const structured = result.structuredContent;
	if (structured !== undefined && structured !== null && !repeatsInText(structured, content))
		content.push({ type: "text", text: JSON.stringify(structured) });
	return content;
}

function repeatsInText(structured: unknown, content: ReadonlyArray<{ type: string; text?: string }>): boolean {
	return content.some(part => {
		if (part.type !== "text" || !part.text?.trim()) return false;
		try {
			return Bun.deepEquals(JSON.parse(part.text), structured);
		} catch {
			return false;
		}
	});
}

function toolOutput(app: ChatGptApp, result: ChatGptToolResult) {
	const content = modelContent(app, result);
	if (result.isError === true) {
		const message = content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		throw new Error(`${app.name} reported an error${message ? `: ${message}` : "."}`);
	}
	// Code that calls the tool (eval) reads the structured data without parsing the text.
	return {
		content,
		details: result.structuredContent === undefined ? undefined : { structuredContent: result.structuredContent },
	};
}

/**
 * One listing per credential store and app set, shared by a session and its subagents. Another
 * store (another host's sessions in the same process) gets its own client and account.
 */
type AppsListing = { client: ChatGptAppsClient; apps: ChatGptApp[] };
const listingsByStore = new WeakMap<AuthStorage, Map<string, Promise<AppsListing>>>();

function listing(storage: AuthStorage, policy: ChatGptAppsPolicy): Promise<AppsListing> {
	const listings = listingsByStore.get(storage) ?? new Map<string, Promise<AppsListing>>();
	listingsByStore.set(storage, listings);
	const key = JSON.stringify(policy);
	let pending = listings.get(key);
	if (!pending) {
		const client = new ChatGptAppsClient(storage);
		pending = client.listApps(AbortSignal.timeout(30_000)).then(
			all => ({ client, apps: all.filter(app => chosenByPolicy(policy, app.id)) }),
			error => {
				// The next session may try again; this one goes on without the apps.
				listings.delete(key);
				throw error;
			},
		);
		listings.set(key, pending);
	}
	return pending;
}

function registerApps(pi: ExtensionAPI, client: ChatGptAppsClient, apps: readonly ChatGptApp[]): void {
	const taken = new Set<string>();
	for (const app of apps) {
		// The app's catalog row, keyed by its id so a connector of the same name keeps its own; tool proxies carry these extra fields through.
		const service = {
			mcpServerId: app.id,
			mcpServerDescription: app.description ?? `${app.name}, through the person's ChatGPT account`,
		};
		for (const tool of app.tools) {
			const name = chatGptToolName(app, tool.name);
			if (taken.has(name)) continue;
			taken.add(name);
			pi.registerTool({
				name,
				label: name,
				description: `${app.name}, through the person's ChatGPT account: ${tool.description}`,
				parameters: tool.inputSchema as never,
				// Like an MCP tool: changes stay conservative, the read-only hint only informs.
				approval: "write",
				mcpServerName: app.name,
				...service,
				mcpToolName: tool.name,
				mcpReadOnlyHint: tool.readOnly,
				strict: false,
				async execute(_id, args, signal) {
					return toolOutput(app, await client.callTool(tool.name, args, signal));
				},
			});
		}
	}
}

/**
 * Starts the listing at once, so it never delays the session's start, and registers the chosen apps'
 * tools at the first of these:
 * - in the factory, when the listing is already in (a subagent, a later session), so the tools are
 *   part of the session's first tool set;
 * - in the first prompt, which waits for the listing as long as a first turn waits for MCP servers.
 *   Tools registered from its `input` handler are settled, system prompt included, before the turn
 *   is built, so "check my Gmail" as the first message finds Gmail;
 * - when the listing arrives while no prompt waits for it.
 * A session shut down by then gets nothing.
 */
export function createChatGptAppsExtension(storage: AuthStorage, policy: ChatGptAppsPolicy): ExtensionFactory {
	return pi => {
		let closed = false;
		let registered = false;
		/** The first prompt's wait, which a prompt sent during it shares: sessions wait for the listing once. */
		let firstPromptWait: Promise<void> | undefined;
		let waiting = false;
		pi.on("session_shutdown", () => {
			closed = true;
		});
		const shared = listing(storage, policy);
		const register = (result: AppsListing | undefined) => {
			if (registered || closed || !result) return;
			registered = true;
			registerApps(pi, result.client, result.apps);
		};
		if (Bun.peek.status(shared) === "fulfilled") {
			register(Bun.peek(shared) as AppsListing);
			return;
		}
		const listed = shared.catch(error => {
			logger.warn("ChatGPT apps unavailable", { error: error instanceof Error ? error.message : String(error) });
			return undefined;
		});
		// A listing slower than the first prompt's wait registers when it arrives, like a late MCP server.
		void listed.then(result => {
			if (!waiting) register(result);
		});
		pi.on("input", async () => {
			if (registered || closed) return;
			firstPromptWait ??= (async () => {
				waiting = true;
				try {
					const timeout = Bun.sleep(MCP_DISCOVERY_TURN_WAIT_MS).then(() => undefined);
					register(await Promise.race([listed, timeout]));
				} finally {
					waiting = false;
				}
				// The wait can end as the listing lands, after the listing's own callback skipped it.
				if (!registered) void listed.then(register);
			})();
			await firstPromptWait;
		});
	};
}
