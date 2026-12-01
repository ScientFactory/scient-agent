import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import * as path from "node:path";

/**
 * The HKDF info every sealed credential row's key is derived with. Users' stored sign-ins were sealed with
 * these exact bytes, so they never follow a product or wording change: other bytes would leave every row
 * unopenable. Oh My Pi seals with "omp credential v1"; Scient Agent has always sealed with this value.
 */
export const CREDENTIAL_HKDF_INFO = "Scient Agent credential v1";

function canonicalDatabasePath(dbPath: string): string {
	const absolute = path.resolve(dbPath);
	try {
		return realpathSync.native(absolute);
	} catch {
		// A key can be inspected before the database itself is created.
		try {
			return path.join(realpathSync.native(path.dirname(absolute)), path.basename(absolute));
		} catch {
			return absolute;
		}
	}
}

/** Scope the OS vault to the database protected by its SQLite write lock. */
export function credentialVaultEntry(dbPath: string): { service: string; name: string } | undefined {
	if (!dbPath || dbPath === ":memory:") return undefined;
	const scope = createHash("sha256").update(canonicalDatabasePath(dbPath)).digest("hex");
	return { service: "com.scientfactory.agent", name: `credential-key-${scope}` };
}

/**
 * The file a database's first vault key is created under: beside the canonical database, so every
 * process opening it takes the same lock, whatever root it runs with or path it opened.
 */
export function credentialVaultLockPath(dbPath: string): string {
	return `${canonicalDatabasePath(dbPath)}.vault-key`;
}
