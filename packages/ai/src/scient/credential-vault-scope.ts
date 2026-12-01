import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import * as path from "node:path";

/** Scope the OS vault to the database protected by its SQLite write lock. */
export function credentialVaultEntry(dbPath: string): { service: string; name: string } | undefined {
	if (!dbPath || dbPath === ":memory:") return undefined;
	const absolute = path.resolve(dbPath);
	let canonical = absolute;
	try {
		canonical = realpathSync.native(absolute);
	} catch {
		// A key can be inspected before the database itself is created.
		try {
			canonical = path.join(realpathSync.native(path.dirname(absolute)), path.basename(absolute));
		} catch {}
	}
	const scope = createHash("sha256").update(canonical).digest("hex");
	return { service: "com.scientfactory.agent", name: `credential-key-${scope}` };
}
