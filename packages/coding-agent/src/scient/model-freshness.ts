import { withoutCommandCredentials } from "./discovery-credentials";
import type { ModelRegistry } from "../config/model-registry";

export interface ModelFreshness {
	lastSuccessAt: string | null;
	pending: boolean;
	error: string | null;
}

interface RefreshState {
	scope?: bigint;
	lastSuccessAt: string | null;
	/** The newest request; an older one it replaced may still be settling. */
	pending?: PendingRefresh;
	error: string | null;
}
interface PendingRefresh {
	forced: boolean;
	/** Credentials the request started with, so a changed account never joins it. */
	credentials: bigint;
	done: Promise<void>;
}
// Registry identity owns auth, profile, endpoints and cache namespaces. Never share across sessions.
const states = new WeakMap<ModelRegistry, RefreshState>();
function scopeOf(registry: ModelRegistry): bigint {
	return Bun.hash.wyhash(`${registry.discoveryCredentialIdentity()}:${registry.getDiscoveryScopeRevision()}`);
}
function stateFor(registry: ModelRegistry): RefreshState {
	let state = states.get(registry);
	if (!state) {
		state = {
			error: null,
			lastSuccessAt: null,
			scope: scopeOf(registry),
		};
		states.set(registry, state);
	}
	return state;
}

export function modelFreshness(registry: ModelRegistry): ModelFreshness {
	const state = stateFor(registry);
	const scope = scopeOf(registry);
	if (state.scope !== scope) {
		state.scope = scope;
		state.lastSuccessAt = null;
		state.error = null;
	}
	const configured = new Set(registry.getDiscoverableProviders());
	const providers = registry
		.getProviderDiscoveryStates()
		.filter(
			provider =>
				provider.status !== "idle" &&
				!(
					provider.optional &&
					provider.models.length === 0 &&
					(provider.status === "unavailable" || provider.status === "unauthenticated")
				) &&
				((provider.status === "unauthenticated" && provider.error !== undefined) ||
					registry.hasConcreteAuth(provider.provider) ||
					(configured.has(provider.provider) && !provider.optional) ||
					(provider.optional && provider.models.length > 0)),
		);
	const failures = providers.filter(
		provider =>
			provider.error ||
			(provider.stale && provider.source === "cache") ||
			provider.status === "unavailable" ||
			provider.status === "unauthenticated",
	);
	// Cached rows carry their last remote fetch time, including retained rows after failure.
	const dates = providers.map(provider => provider.fetchedAt);
	if (
		dates.length &&
		dates.every((date): date is number => date !== undefined) &&
		((!state.error && !failures.length) || state.lastSuccessAt === null)
	) {
		state.lastSuccessAt = new Date(Math.min(...dates)).toISOString();
	}
	return {
		lastSuccessAt: state.lastSuccessAt,
		pending: state.pending !== undefined || registry.isBackgroundRefreshPending(),
		error:
			state.error ??
			(failures.length
				? `Model discovery failed for: ${failures.map(provider => provider.provider).join(", ")}`
				: null),
	};
}

/** Explicit refresh bypasses the warm cache; passive opens use upstream TTL and never mint command keys. */
export async function refreshModels(registry: ModelRegistry, force = true): Promise<ModelFreshness> {
	const state = stateFor(registry);
	const credentials = registry.discoveryCredentialIdentity();
	const active = state.pending;
	if (active?.credentials === credentials) {
		await active.done;
		// An explicit refresh must not be satisfied by a passive cache read.
		if (force && !active.forced) return refreshModels(registry, true);
		while (state.pending) await state.pending.done;
		return modelFreshness(registry);
	}
	const completion = Promise.withResolvers<void>();
	const request: PendingRefresh = { forced: force, credentials, done: completion.promise };
	state.pending = request;
	let error: string | null = null;
	try {
		await registry.awaitBackgroundRefresh();
		if (force) await registry.refresh("online", { refreshCommandCredentials: true });
		else await withoutCommandCredentials(() => registry.refreshIfStale());
	} catch {
		// Provider details may contain credentials; expose a safe aggregate failure only.
		error = "Model discovery refresh failed";
	}
	// A replaced request leaves the outcome to its successor.
	if (state.pending === request) {
		// Adopt a scope this pass discovered first; adopting it later would clear the error.
		modelFreshness(registry);
		state.error = error;
		state.pending = undefined;
	}
	completion.resolve();
	while (state.pending) await state.pending.done;
	return modelFreshness(registry);
}
