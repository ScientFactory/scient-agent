/**
 * The prompt-cache entry a reply confirmed, for an RPC host that compacts an idle conversation just
 * before the entry expires (Scient Desktop's "Compact idle threads"). The session already tracks
 * the entry for the status line and the cache warmer; this file puts it on the reply's `message_end`.
 *
 * Only an entry a response this process saw confirmed is reported, while the next request would
 * still read it. An inferred entry, a changed conversation and a cache that never expires report
 * nothing. The agent's own idle compaction stays a terminal feature, so the two never race.
 */
import type { Settings } from "../config/settings";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import type { PromptCacheTier } from "../session/cache-warmer";
import { cfgApplyToolChangesImmediately, cfgCompactionIdleEnabled } from "../session/context-settings";

export interface RpcPromptCacheEntry {
	/** Retention tier the provider wrote the entry under: `short` (minutes) or `long` (about an hour). */
	tier: PromptCacheTier;
	/** Epoch ms when a request last wrote or read the entry: the send time, not the reply's end. */
	touchedAt: number;
	/** How long the provider keeps the entry after `touchedAt`. */
	ttlMs: number;
}

export type PromptCacheSession = Pick<AgentSession, "getPromptCacheStatus">;

/** The confirmed, still-readable entry at `nowMs`; undefined when there is none or it never expires. */
export function confirmedPromptCache(session: PromptCacheSession, nowMs = Date.now()): RpcPromptCacheEntry | undefined {
	// The token count only describes the next request; nothing here reads it.
	const status = session.getPromptCacheStatus(nowMs, 0);
	if (!status || status.inferred || status.state !== "warm" || status.ttlMs === undefined) return undefined;
	return { tier: status.tier, touchedAt: status.touchedAt, ttlMs: status.ttlMs };
}

/**
 * `event`, with the confirmed entry on an assistant reply's `message_end` and on `cache_warming_stopped`:
 * a host compacts an idle conversation at that stop, while nothing keeps the entry warm any longer.
 */
export function withPromptCache(
	event: AgentSessionEvent,
	session: PromptCacheSession,
): AgentSessionEvent & { promptCache?: RpcPromptCacheEntry } {
	const carries =
		(event.type === "message_end" && event.message.role === "assistant") || event.type === "cache_warming_stopped";
	if (!carries) return event;
	const promptCache = confirmedPromptCache(session);
	return promptCache === undefined ? event : { ...event, promptCache };
}

/**
 * Turns the agent's own idle compaction off for a process serving an RPC host, whatever the
 * configuration says: the host compacts an idle conversation itself, at `cache_warming_stopped`,
 * and the agent compacting a long conversation again on its next prompt would race it.
 */
export function leaveIdleCompactionToHost(settings: Settings, rpcHost: boolean): void {
	if (rpcHost) cfgCompactionIdleEnabled.override(settings, false);
}

/** Whether this process serves an RPC host, whose tool changes apply at once unless configured. */
let hostAppliesToolChanges = false;

/**
 * Applies tool and MCP changes at once in a process serving an RPC host: a person who adds a
 * connector or signs in to an MCP server in the host expects the agent to have its tools on the next
 * turn, at the cost of one prompt-cache break, instead of at the next context refresh.
 */
export function applyHostToolChangesAtOnce(rpcHost: boolean): void {
	hostAppliesToolChanges = rpcHost;
}

/**
 * Whether tool and MCP changes apply at once: `context.applyToolChangesImmediately` wherever a layer
 * configures it, even after startup, and otherwise the RPC host's default.
 */
export function appliesToolChangesAtOnce(settings: Settings): boolean {
	if (cfgApplyToolChangesImmediately.isConfigured(settings)) return cfgApplyToolChangesImmediately.get(settings);
	return hostAppliesToolChanges;
}
