/** One provider request owns publication until it settles or a stronger/new-identity request replaces it. */
export interface ProviderDiscoveryLease {
	generation: number;
	controller: AbortController;
	identity: bigint;
	strength: number;
	active: boolean;
	done: Promise<void>;
	settle: () => void;
}
