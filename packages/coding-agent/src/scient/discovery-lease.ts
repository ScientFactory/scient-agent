/** What a discovery result depends on. Two passes with the same identity can share one result. */
export interface ProviderDiscoveryIdentity {
	/** Credentials, endpoint overrides and configured discovery. */
	inputs: bigint;
	/** Extension hooks have no comparable value, so a re-registration is a new identity. */
	manager: unknown;
	hook: unknown;
}

export function sameDiscoveryIdentity(a: ProviderDiscoveryIdentity, b: ProviderDiscoveryIdentity): boolean {
	return a.inputs === b.inputs && a.manager === b.manager && a.hook === b.hook;
}

/** One provider request owns publication until it settles or a stronger/new-identity request replaces it. */
export interface ProviderDiscoveryLease {
	generation: number;
	controller: AbortController;
	identity: ProviderDiscoveryIdentity;
	/** The credentials the request started with; its results serve no others. */
	credentials: bigint;
	strength: number;
	active: boolean;
	done: Promise<void>;
	settle: () => void;
}
