import { logger } from "@oh-my-pi/pi-utils";
import type { SqliteAuthCredentialStore } from "../auth/sqlite-credential-store";
import type { OAuthCredential } from "../auth/types";

/** Legacy server-bound credential prefix (`mcp_oauth:server:<profile>:<encoded name>:<serverUrl>`). */
const BOUND_PREFIX = "mcp_oauth:server:";
/** Upstream profile-scoped URL-keyed credential prefix (`mcp_oauth:profile:<profile>:<serverUrl>`). */
const PROFILE_PREFIX = "mcp_oauth:profile:";

/** Map a legacy server-bound credential key to its upstream profile-scoped URL key. */
function targetUrlCredentialId(boundProvider: string): string | undefined {
	if (!boundProvider.startsWith(BOUND_PREFIX)) return undefined;
	const profileEnd = boundProvider.indexOf(":", BOUND_PREFIX.length);
	if (profileEnd === -1) return undefined;
	const nameEnd = boundProvider.indexOf(":", profileEnd + 1);
	if (nameEnd === -1) return undefined;
	const profile = boundProvider.slice(BOUND_PREFIX.length, profileEnd);
	const serverUrl = boundProvider.slice(nameEnd + 1);
	if (!profile || !serverUrl) return undefined;
	return `${PROFILE_PREFIX}${profile}:${serverUrl}`;
}

function expiryOf(credential: OAuthCredential): number {
	return typeof credential.expires === "number" && Number.isFinite(credential.expires)
		? credential.expires
		: Number.NEGATIVE_INFINITY;
}

/**
 * One-time idempotent migration from legacy `mcp_oauth:server:<profile>:<name>:<url>` rows
 * to upstream URL-keyed `mcp_oauth:profile:<profile>:<url>` rows.
 *
 * - Runs on local SQLite store open (never on a remote broker client; the broker migrates its own DB).
 * - Copies only when the target URL key does not already have an active credential.
 * - When multiple bound rows share `<profile>:<url>`, selects the one with the latest `expires`.
 * - Retires only the bound rows it could read. A row sealed under a vault key this build does not
 *   hold (an unsigned build, another machine's key) reads as nothing, so it stays for a build that can
 *   open it; retiring it would lose the person's only sign-in.
 * - The target check and the copy run back to back with no await between them in this process.
 * - Confidential clients that did not store `clientSecret` on legacy bound rows will need one re-login
 *   when their access token expires; this migration preserves their current token until then.
 */
export async function migrateServerBoundMcpOAuthCredentials(store: SqliteAuthCredentialStore): Promise<void> {
	const boundByTarget = new Map<string, string[]>();
	for (const provider of store.listProviders()) {
		const target = targetUrlCredentialId(provider);
		if (!target) continue;
		const group = boundByTarget.get(target);
		if (group) group.push(provider);
		else boundByTarget.set(target, [provider]);
	}
	if (boundByTarget.size === 0) return;

	try {
		for (const [target, boundProviders] of boundByTarget) {
			let best: OAuthCredential | undefined;
			const readable: string[] = [];
			for (const provider of boundProviders) {
				const rows = store.listAuthCredentials(provider);
				if (rows.length === 0) continue;
				readable.push(provider);
				for (const row of rows) {
					if (row.credential.type !== "oauth") continue;
					if (!best || expiryOf(row.credential) > expiryOf(best)) best = row.credential;
				}
			}
			if (readable.length === 0) continue;
			if (best && store.listAuthCredentials(target).length === 0) {
				await store.replaceAuthCredentials(target, [best]);
			}
			for (const provider of readable) {
				await store.deleteAuthCredentials(provider, "migrated to url-keyed mcp oauth");
			}
		}
	} catch (error) {
		logger.warn("Migrating legacy server-bound MCP OAuth credentials failed", { error });
	}
}
