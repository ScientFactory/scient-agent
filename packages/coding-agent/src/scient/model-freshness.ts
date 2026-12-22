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
	pending?: Promise<void>;
	forced?: boolean;
	error: string | null;
}
// Registry identity owns auth, profile, endpoints and cache namespaces. Never share across sessions.
const states = new WeakMap<ModelRegistry, RefreshState>();
function stateFor(registry: ModelRegistry): RefreshState {
	let state = states.get(registry);
	if (!state) {
		state = {
			error: null,
			lastSuccessAt: null,
			scope: Bun.hash(
				JSON.stringify([registry.authStorage.credentials.all(), registry.getDiscoveryScopeRevision()]),
			),
		};
		states.set(registry, state);
	}
	return state;
}

export function modelFreshness(registry: ModelRegistry): ModelFreshness {
	const state = stateFor(registry);
	const scope = Bun.hash(
		JSON.stringify([registry.authStorage.credentials.all(), registry.getDiscoveryScopeRevision()]),
	);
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
	if (state.pending) {
		const wasForced = state.forced;
		await state.pending;
		if (!force || wasForced) return modelFreshness(registry);
		// An explicit refresh must not be satisfied by a passive cache read.
		return refreshModels(registry, true);
	}
	state.forced = force;
	state.pending = (async () => {
		await registry.awaitBackgroundRefresh();
		try {
			if (force) await registry.refresh("online", { refreshCommandCredentials: true });
			else await withoutCommandCredentials(() => registry.refreshIfStale());
			state.error = null;
		} catch {
			// Provider details may contain credentials; expose a safe aggregate failure only.
			state.error = "Model discovery refresh failed";
		}
	})();
	try {
		await state.pending;
	} finally {
		state.pending = undefined;
		state.forced = undefined;
	}
	return modelFreshness(registry);
}
