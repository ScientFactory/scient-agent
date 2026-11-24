/**
 * Legacy server-bound MCP OAuth rows move to upstream's URL key once, and a row this
 * build cannot open is never retired, so the build that can open it still migrates it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import {
	SqliteAuthCredentialStore,
	type SqliteAuthCredentialStoreOptions,
} from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth/types";
import { migrateServerBoundMcpOAuthCredentials } from "@oh-my-pi/pi-ai/scient/mcp-oauth-migration";
import { TempDir } from "@oh-my-pi/pi-utils";

const BOUND = "mcp_oauth:server:default:figma%40openai-curated%3Afigma:https://mcp.figma.com/mcp";
const TARGET = "mcp_oauth:profile:default:https://mcp.figma.com/mcp";
const login: AuthCredential = { type: "oauth", access: "access", refresh: "refresh", expires: 2 };

describe("legacy MCP OAuth migration", () => {
	let dir: TempDir;
	let dbPath: string;
	const cipher = new CredentialCipher(new Uint8Array(32).fill(9));
	const open = (options: SqliteAuthCredentialStoreOptions = {}) => {
		const db = new Database(dbPath);
		return { db, store: new SqliteAuthCredentialStore(db, options) };
	};

	beforeEach(() => {
		dir = TempDir.createSync("@pi-mcp-oauth-migration-");
		dbPath = path.join(dir.path(), "agent.db");
	});
	afterEach(() => dir.removeSync());

	it("copies a readable legacy sign-in to the URL key and retires the legacy row", async () => {
		const { db, store } = open();
		await store.replaceAuthCredentials(BOUND, [login]);
		await migrateServerBoundMcpOAuthCredentials(store, db);
		expect(store.listAuthCredentials(TARGET).map(row => row.credential)).toEqual([login]);
		expect(store.listAuthCredentials(BOUND)).toEqual([]);
		store.close();
	});

	it("leaves a sealed legacy sign-in it cannot open for a build that can", async () => {
		const sealing = open({ cipher, encrypt: true });
		await sealing.store.replaceAuthCredentials(BOUND, [login]);
		sealing.store.close();

		const keyless = open();
		await migrateServerBoundMcpOAuthCredentials(keyless.store, keyless.db);
		keyless.store.close();

		const keyed = open({ cipher, encrypt: true });
		expect(keyed.store.listAuthCredentials(BOUND).map(row => row.credential)).toEqual([login]);
		await migrateServerBoundMcpOAuthCredentials(keyed.store, keyed.db);
		expect(keyed.store.listAuthCredentials(TARGET).map(row => row.credential)).toEqual([login]);
		expect(keyed.store.listAuthCredentials(BOUND)).toEqual([]);
		keyed.store.close();
	});

	it("never overwrites a sealed URL sign-in this build cannot open with a readable legacy row", async () => {
		const newer: AuthCredential = { type: "oauth", access: "newer", refresh: "newer-r", expires: 10 };
		const sealing = open({ cipher, encrypt: true });
		await sealing.store.replaceAuthCredentials(TARGET, [newer]);
		sealing.store.close();

		const keyless = open();
		await keyless.store.replaceAuthCredentials(BOUND, [login]);
		await migrateServerBoundMcpOAuthCredentials(keyless.store, keyless.db);
		expect(keyless.store.listAuthCredentials(BOUND)).toEqual([]);
		keyless.store.close();

		const keyed = open({ cipher, encrypt: true });
		expect(keyed.store.listAuthCredentials(TARGET).map(row => row.credential)).toEqual([newer]);
		keyed.store.close();
	});
});
