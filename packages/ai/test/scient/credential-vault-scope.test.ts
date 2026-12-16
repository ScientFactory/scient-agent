import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as vault from "../../src/auth/credential-cipher";
import { SqliteAuthCredentialStore } from "../../src/auth/sqlite-credential-store";
import {
	CREDENTIAL_HKDF_INFO,
	credentialVaultEntry,
	credentialVaultLockPath,
} from "../../src/scient/credential-vault-scope";

test("opens a row sealed by earlier releases, whose key derivation never changes", () => {
	// Sealed with the derivation every released Scient Agent used, under the master key 0x00..0x1f.
	const sealed = {
		data: "sN2aPOHWaOMyY5kTgPnEIH3UJfFC9NFmyQTWjWCsG0/SsQc1siC4aPRjpiPHmlizHZHtKqY=",
		salt: "CnGRE31p40i23Eox6nqhBg==",
	};
	const cipher = new vault.CredentialCipher(Uint8Array.from({ length: 32 }, (_, index) => index));
	expect(CREDENTIAL_HKDF_INFO).toBe("Scient Agent credential v1");
	expect(cipher.open(sealed)).toBe(JSON.stringify({ type: "api_key", key: "sk-fixture" }));
});

test("keeps credential keys separate through simultaneous opens and a one-profile key change", async () => {
	await using temp = await TempDir.create("scient-vault-");
	const a = temp.join("first", "agent.db");
	const b = temp.join("second", "agent.db");
	const keys = new Map<string, Uint8Array>();
	const read = vi.spyOn(vault, "loadCredentialCipher").mockImplementation(async (database, options) => {
		const id = credentialVaultEntry(database)?.name;
		if (!id) throw new Error("Expected a persistent database");
		if (options?.create && !keys.has(id)) keys.set(id, crypto.getRandomValues(new Uint8Array(32)));
		const key = keys.get(id);
		return key && new vault.CredentialCipher(key);
	});
	const current = vi.spyOn(vault, "readCredentialMasterKey").mockImplementation(async database => {
		const id = credentialVaultEntry(database)?.name;
		const key = id ? keys.get(id) : undefined;
		return key ? Buffer.from(key).toString("base64") : null;
	});
	const write = vi.spyOn(vault, "storeCredentialMasterKey").mockImplementation(async (database, key) => {
		const id = credentialVaultEntry(database)?.name;
		if (!id) throw new Error("Expected a persistent database");
		keys.set(id, key);
		return new vault.CredentialCipher(key);
	});
	const stores: SqliteAuthCredentialStore[] = [];
	const open = async (dbPath: string) => {
		const store = await SqliteAuthCredentialStore.open(dbPath, { encrypt: true });
		stores.push(store);
		return store;
	};
	try {
		const [first, second] = await Promise.all([open(a), open(b)]);
		await first.upsertAuthCredential("anthropic", { type: "api_key", key: "fixture-first" });
		await second.upsertAuthCredential("anthropic", { type: "api_key", key: "fixture-second" });
		expect(keys.size).toBe(2);
		const secondKey = keys.get(credentialVaultEntry(b)!.name);
		expect(await first.rekey(new Uint8Array(32).fill(9))).toBe(1);
		expect(keys.get(credentialVaultEntry(b)!.name)).toBe(secondKey);
		first.close();
		second.close();
		stores.length = 0;
		const [reopenedFirst, reopenedSecond] = await Promise.all([open(a), open(b)]);
		expect(reopenedFirst.listAuthCredentials("anthropic")[0]?.credential).toEqual({
			type: "api_key",
			key: "fixture-first",
		});
		expect(reopenedSecond.listAuthCredentials("anthropic")[0]?.credential).toEqual({
			type: "api_key",
			key: "fixture-second",
		});
	} finally {
		for (const store of stores) store.close();
		read.mockRestore();
		current.mockRestore();
		write.mockRestore();
	}
});

test("a path through a linked profile resolves to the same vault scope", async () => {
	await using temp = await TempDir.create("scient-vault-");
	const profile = temp.join("profile");
	const alias = temp.join("alias");
	await fs.mkdir(profile);
	await fs.symlink(profile, alias, process.platform === "win32" ? "junction" : "dir");
	const direct = path.join(profile, "agent.db");
	const linked = path.join(alias, "agent.db");
	expect(credentialVaultEntry(direct)).toBeDefined();
	expect(credentialVaultEntry(linked)).toEqual(credentialVaultEntry(direct));
	expect(credentialVaultLockPath(linked)).toBe(credentialVaultLockPath(direct));
	await Bun.write(direct, "");
	expect(credentialVaultEntry(linked)).toEqual(credentialVaultEntry(direct));
	// Processes with different roots still meet at the database's own lock.
	expect(credentialVaultLockPath(linked)).toBe(credentialVaultLockPath(direct));
	expect(path.dirname(credentialVaultLockPath(linked))).toBe(await fs.realpath(profile));
	expect(credentialVaultEntry(":memory:")).toBeUndefined();
});
