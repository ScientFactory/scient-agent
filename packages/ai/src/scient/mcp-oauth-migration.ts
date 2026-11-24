import type { Database } from "bun:sqlite";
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
 * - Runs each URL group in an immediate SQLite transaction when `db` is supplied, so a concurrent
 *   process writing a new URL login cannot be overwritten.
 * - Copies only when the target URL key has no active row at all (readable or sealed under another
 *   key), and verifies the insert succeeded before retiring any source row.
 * - When multiple bound rows share `<profile>:<url>`, selects the one with the latest `expires`.
 * - Retires only the specific bound row IDs it could read. A row sealed under a vault key this build
 *   does not hold (an unsigned build, another machine's key) reads as nothing, so it stays active
 *   for a build that can open it; retiring it would lose the person's only sign-in.
 * - Confidential clients that did not store `clientSecret` on legacy bound rows will need one re-login
 *   when their access token expires; this migration preserves their current token until then.
 */
export async function migrateServerBoundMcpOAuthCredentials(
	store: SqliteAuthCredentialStore,
	db?: Database,
): Promise<void> {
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
			const pending: Promise<unknown>[] = [];
			const migrateGroup = () => {
				const activeProviders = new Set(store.listProviders());
				let best: OAuthCredential | undefined;
				const readableIds: number[] = [];
				for (const provider of boundProviders) {
					for (const row of store.listAuthCredentials(provider)) {
						readableIds.push(row.id);
						if (row.credential.type !== "oauth") continue;
						if (!best || expiryOf(row.credential) > expiryOf(best)) best = row.credential;
					}
				}
				if (readableIds.length === 0) return;
				if (!activeProviders.has(target)) {
					if (!best) return;
					pending.push(store.replaceAuthCredentials(target, [best]));
					// Retire source rows only when the target row is actually active in SQLite.
					if (!store.listProviders().includes(target)) return;
				}
				for (const id of readableIds) {
					pending.push(store.deleteAuthCredential(id, "migrated to url-keyed mcp oauth"));
				}
			};
			if (db) db.transaction(migrateGroup).immediate();
			else migrateGroup();
			await Promise.all(pending);
		}
	} catch (error) {
		logger.warn("Migrating legacy server-bound MCP OAuth credentials failed", { error });
	}
}
