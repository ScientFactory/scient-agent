import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import type { ModelRegistry } from "../config/model-registry";

/** One entry of the agent's sign-in list, as `get_login_providers` reports it to a host. */
export interface RpcLoginProvider {
	id: string;
	name: string;
	available: boolean;
	/** Usable now, from a stored sign-in or from the environment. */
	authenticated: boolean;
	/** `account` signs in through a browser or device flow; `key` asks for a pasted API key. */
	kind: "account" | "key";
	/** A sign-in is stored for it, so `logout` has something to remove. */
	stored: boolean;
	/**
	 * The id its sign-in is stored under. Entries with the same `store` are ways
	 * to sign in to one account (the ChatGPT browser and device flows both store
	 * `openai-codex`), and share their status and their sign-out.
	 */
	store: string;
	/** Email identities supplied by active stored OAuth accounts; no tokens or keys. */
	emails?: string[];
}

/**
 * The id a sign-in entry's credentials are stored under. Two entries can share
 * one store (the ChatGPT browser and device flows both sign in to
 * `openai-codex`), so status and sign-out follow this id, not the entry's.
 */
export function signInStoreId(providerId: string): string | undefined {
	const provider = getOAuthProviders().find(candidate => candidate.id === providerId);
	return provider ? (provider.storeCredentialsAs ?? provider.id) : undefined;
}

/**
 * Sign-ins implemented by a hook that ask for a pasted key. A hook is how a
 * sign-in is implemented, not what it asks for, so these are named here.
 */
const KEY_HOOKS: ReadonlySet<string> = new Set([
	"alibaba-coding-plan",
	"alibaba-token-plan",
	"cloudflare-ai-gateway",
	"cloudflare-workers-ai",
	"otari",
	"xiaomi",
]);

/** Whether an entry signs in with an account or asks for a pasted key. */
export function signInKind(providerId: string): RpcLoginProvider["kind"] {
	const login = authPolicyFor(providerId)?.login;
	// An entry an extension registered has no auth policy: it signs in with an account.
	if (login === undefined) return "account";
	if (login.kind === "api-key") return "key";
	return login.kind === "custom" && KEY_HOOKS.has(login.hook) ? "key" : "account";
}

/**
 * With an auth broker the broker holds the sign-ins, and this process only has
 * a snapshot of them, in memory and cached on disk. Removing one here cannot
 * promise that the next process will not find it again, so over RPC a broker's
 * sign-ins are listed as not removable and a sign-out is refused. The store
 * that is active decides this (`credentials.heldByBroker`), not the
 * configuration: after a failed switch between stores the two can disagree.
 */
export const BROKER_SIGN_OUT_REFUSAL =
	"Sign-ins are held by the auth broker this agent is connected to. Sign out there.";

/**
 * Adds what a host shows of each listed sign-in beyond Oh My Pi's fields:
 * whether it signs in with an account or a key, the store that holds it,
 * whether it is stored there, and the accounts it holds.
 */
export function addSignInDetails(providers: readonly { id: string }[], authStorage: AuthStorage): void {
	const heldByBroker = authStorage.credentials.heldByBroker;
	for (const provider of providers) {
		const storeId = signInStoreId(provider.id) ?? provider.id;
		const emails = [
			...new Set(
				authStorage.credentials.list(storeId).flatMap(row => {
					if (row.disabledCause !== null || row.credential.type !== "oauth") return [];
					const email = row.credential.email?.trim().toLowerCase();
					return email && email.length <= 254 && /^[^\s@]+@[^\s@]+$/u.test(email) ? [email] : [];
				}),
			),
		].slice(0, 32);
		Object.assign(provider, {
			kind: signInKind(provider.id),
			stored: !heldByBroker && authStorage.credentials.has(storeId),
			store: storeId,
			...(emails.length > 0 ? { emails } : {}),
		} satisfies Partial<RpcLoginProvider>);
	}
}

/**
 * Removes every stored sign-in of one entry. A key that comes from the
 * environment is not stored and stays; the entry then still lists as
 * `authenticated` with `stored: false`.
 *
 * Returns `false` for an entry the agent does not know. Throws with an auth
 * broker (see {@link BROKER_SIGN_OUT_REFUSAL}). Throws when the store
 * still holds the sign-in afterwards: both stores swallow a failed delete (a
 * locked database, a broker that refused), and a host must not be told a
 * sign-in is gone while the next process would still find it. `revalidate`
 * reads the store itself; with an auth broker, `reload` would only read the
 * local snapshot the failed delete already emptied.
 */
export async function removeStoredSignIn(
	authStorage: Pick<AuthStorage, "credentials">,
	providerId: string,
): Promise<boolean> {
	const storeId = signInStoreId(providerId);
	if (storeId === undefined) return false;
	if (authStorage.credentials.heldByBroker) throw new Error(BROKER_SIGN_OUT_REFUSAL);
	await authStorage.credentials.revalidate();
	await authStorage.credentials.remove(storeId);
	// `remove` clears this process's copy whatever the store did. Read the store again.
	await authStorage.credentials.revalidate();
	if (authStorage.credentials.has(storeId)) {
		throw new Error(`The stored sign-in for ${providerId} could not be removed. Try again.`);
	}
	return true;
}

/** What Scient's part of the RPC `logout` command answers. */
export type RpcSignOut = { data: { providerId: string } } | { error: string };

/**
 * Scient's part of the RPC `logout` command: a sign-out that names no
 * `credentialId`, which signs out a whole entry as Scient Desktop hosts before
 * Oh My Pi's per-account logout do, and any sign-out while an auth broker holds
 * the sign-ins, which stay with the broker. Every stored sign-in of the entry is
 * removed, or the command fails. Oh My Pi's per-account logout handles the rest.
 */
export async function signOutOverRpc(registry: ModelRegistry, providerId: unknown): Promise<RpcSignOut> {
	if (typeof providerId !== "string") return { error: "providerId must be a string" };
	if (registry.authStorage.credentials.heldByBroker) return { error: BROKER_SIGN_OUT_REFUSAL };
	try {
		if (!(await removeStoredSignIn(registry.authStorage, providerId))) {
			return { error: `Unknown sign-in provider: ${providerId}` };
		}
		registry.reapplySignInProjections();
		return { data: { providerId } };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}
