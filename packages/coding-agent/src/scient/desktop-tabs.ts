import {
	DESKTOP_BUSY,
	desktopWebUrl,
	type ExtToRelayMessage,
	type RelayRpcRequest,
	type TabSnapshot,
} from "../tools/browser/relay/protocol";

type Request = Extract<RelayRpcRequest, { op: "desktop" }>;
interface Client {
	id: number;
	socket: { send(raw: string): void; close(): void };
}
interface Profile {
	instanceId: string;
	code: string;
	socket: unknown;
	info: { desktopSession?: string; desktopCreate?: boolean; userAgent: string } | null;
}
interface Loan<P> {
	client: Client;
	profile: P;
	tabId?: number;
	key?: string;
	created: boolean;
	token: string;
	ready: boolean;
}
interface Shared {
	grant: string;
	identity: string;
	session: string;
	name: string;
	tabs: { id: number; title: string; url: string; active: boolean; windowId: number }[];
}
/** A tab Scient Desktop has on loan: temporary, so never a Chrome refusal of the tab. */
export class DesktopBusyError extends Error {
	constructor() {
		super(DESKTOP_BUSY);
		this.name = "DesktopBusyError";
	}
}

/**
 * The error for an extension RPC's failure reply. The extension's loan refusal arrives as exactly
 * {@link DESKTOP_BUSY}, which every extension build sends, and becomes a {@link DesktopBusyError} here, once.
 */
export function relayRpcError(message: string | undefined): Error {
	return message === DESKTOP_BUSY ? new DesktopBusyError() : new Error(message ?? "extension rpc failed");
}

const profileId = (identity: string) => "chrome-" + Bun.SHA256.hash(identity, "hex").slice(0, 32);

/** A socket holds at most one loan. The worker arbitrates with other native links for that tab. */
export class DesktopTabs<P extends Profile> {
	readonly #loans = new Map<number, Loan<P>>();
	readonly #releasing = new Set<string>();
	constructor(
		private readonly profiles: () => Iterable<P>,
		private readonly rpc: (request: Request, profile: P) => Promise<unknown>,
		private readonly claimed: (key: string) => boolean,
		private readonly onReleaseError: (key: string) => void = () => {},
		private readonly register: (tab: TabSnapshot, profile: P) => void = () => {},
	) {}
	active(client: Client) {
		return this.#loans.has(client.id);
	}
	busy(key: string) {
		return this.#releasing.has(key) || [...this.#loans.values()].some(loan => loan.key === key);
	}
	owns(client: Client, key: string) {
		return this.#loans.get(client.id)?.key === key;
	}
	event(profile: P, event: Extract<ExtToRelayMessage, { t: "cdpEvent" }>) {
		for (const loan of this.#loans.values()) {
			if (loan.ready && loan.profile === profile && loan.tabId === event.tabId)
				loan.client.socket.send(JSON.stringify({ method: "Scient.event", params: event }));
		}
	}
	revoke(identity: string, tabId?: number) {
		for (const loan of this.#loans.values()) {
			if (loan.profile.instanceId !== identity || (tabId !== undefined && loan.tabId !== tabId)) continue;
			this.#loans.delete(loan.client.id);
			loan.client.socket.close();
		}
	}
	async #release(loan: Loan<P>, close = false, abort = false) {
		const { token, tabId, key, created } = loan;
		if (key) this.#releasing.add(key);
		try {
			await this.rpc(
				{
					op: "desktop",
					action: "release",
					token,
					tabId,
					...(created && close ? { close: true } : {}),
					...(created && abort ? { abort: true } : {}),
				},
				loan.profile,
			);
		} catch (error) {
			this.onReleaseError(key ?? "pending");
			if (created && close) throw error;
		} finally {
			if (key) this.#releasing.delete(key);
		}
	}
	disconnect(client: Client) {
		const loan = this.#loans.get(client.id);
		if (!loan) return;
		this.#loans.delete(client.id);
		if (loan.ready || loan.created) void this.#release(loan);
	}
	async command(client: Client, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
		const profiles = [...this.profiles()].filter(p => p.socket && p.info?.desktopSession);
		// Settings receives an opaque handle for this browser run. No grants or tab metadata.
		if (method === "Scient.profiles" || method === "Scient.options") {
			const choices = profiles.map(profile => {
				const session = profile.info!.desktopSession!;
				const identity = profile.instanceId;
				return { profile, identity, session, id: profileId(JSON.stringify([identity, session])) };
			});
			if (method === "Scient.options") {
				const choice = choices.find(row => row.id === params.id);
				if (!choice) throw new Error("Chrome profile changed. Refresh the list.");
				const { profile, identity, session } = choice;
				await this.rpc({ op: "desktop", action: "options", identity, session }, profile);
				return { opened: true };
			}
			const rows = await Promise.all(
				choices.map(async ({ profile, identity, session, id }) => {
					const result = (await this.rpc({ op: "desktop", action: "profile", identity, session }, profile).catch(
						() => null,
					)) as { name: string | null } | null;
					if (!result || !profile.socket || profile.info?.desktopSession !== session) return [];
					return [{ id, name: result.name, ...(result.name?.trim() ? { profileId: profileId(identity) } : {}) }];
				}),
			);
			return { profiles: rows.flat() };
		}
		if (method === "Scient.list") {
			const listed = await Promise.all(
				profiles.map(async profile => {
					const session = profile.info?.desktopSession;
					const result = (await this.rpc({ op: "desktop", action: "list" }, profile).catch(
						() => null,
					)) as Shared | null;
					if (
						!result ||
						result.identity !== profile.instanceId ||
						result.session !== session ||
						session !== profile.info?.desktopSession ||
						!profile.socket
					)
						return [];
					return [
						{
							id: profileId(profile.instanceId),
							name: result.name,
							grant: result.grant,
							...(profile.info?.desktopCreate === true ? { canCreate: true } : {}),
							tabs: result.tabs.map(({ id, ...tab }) => ({
								...tab,
								targetId: "PAGE" + profile.code + "." + id,
							})),
						},
					];
				}),
			);
			return { profiles: listed.flat() };
		}
		if (method === "Scient.borrow" || method === "Scient.create") {
			if (this.active(client)) throw new Error("This connection already has a tab.");
			const profile = profiles.find(p => profileId(p.instanceId) === params.profileId);
			const session = profile?.info?.desktopSession;
			const grant = params.grant;
			if (typeof grant !== "string" || !grant || !profile || !session)
				throw new Error("Chrome profile changed. List shared tabs again.");
			const token = crypto.randomUUID();
			const auth = { token, identity: profile.instanceId, session, grant };
			const loan: Loan<P> = { client, profile, token, ready: false, created: method === "Scient.create" };
			let request: Request;
			if (loan.created) {
				if (!profile.info?.desktopCreate) throw new Error("This Chrome extension cannot create shared tabs.");
				if (typeof params.active !== "boolean") throw new Error("Expected active to be a boolean.");
				request = {
					op: "desktop",
					action: "create",
					...auth,
					url: desktopWebUrl(params.url),
					active: params.active,
				};
			} else {
				const target = typeof params.targetId === "string" ? /^PAGE([\w-]+)\.(\d+)$/.exec(params.targetId) : null;
				if (!target || target[1] !== profile.code)
					throw new Error("Chrome target changed. List shared tabs again.");
				loan.tabId = Number(target[2]);
				loan.key = profile.code + ":" + loan.tabId;
				if (this.claimed(loan.key) || this.busy(loan.key)) throw new Error("Another agent is using this tab.");
				request = { op: "desktop", action: "borrow", ...auth, tabId: loan.tabId };
			}
			this.#loans.set(client.id, loan);
			const current = () => this.#loans.get(client.id) === loan && profile.info?.desktopSession === session;
			try {
				let result = await this.rpc(request, profile);
				if (loan.created) {
					const { tab } = result as { tab: TabSnapshot };
					if (!current() || !Number.isSafeInteger(tab?.tabId) || tab.tabId < 0)
						throw new Error("Chrome control changed.");
					const key = profile.code + ":" + tab.tabId;
					if (this.busy(key)) throw new Error("Another agent is using this tab.");
					loan.tabId = tab.tabId;
					loan.key = key;
					// Reserve before publishing the target to the bridge or starting navigation.
					this.register(tab, profile);
					if (this.claimed(key)) throw new Error("Another agent is using this tab.");
					result = await this.rpc({ op: "desktop", action: "navigate", token, tabId: tab.tabId }, profile);
				}
				if (!current() || !loan.key || this.claimed(loan.key)) throw new Error("Chrome control changed.");
				const tab = result as { title: string; url: string };
				loan.ready = true;
				return {
					...(loan.created ? { targetId: "PAGE" + profile.code + "." + loan.tabId } : {}),
					title: tab.title,
					url: tab.url,
					userAgent: profile.info?.userAgent,
				};
			} catch (error) {
				const owned = this.#loans.get(client.id) === loan;
				if (owned) this.#loans.delete(client.id);
				if (owned || !loan.created) await this.#release(loan, false, owned);
				throw error;
			}
		}
		const loan = this.#loans.get(client.id);
		if (!loan?.ready || loan.tabId === undefined) throw new Error("No borrowed Chrome tab.");
		if (method === "Scient.release") {
			this.#loans.delete(client.id);
			await this.#release(loan, params.close === true);
			return {};
		}
		if (method !== "Scient.send" || typeof params.method !== "string") throw new Error("Unknown Desktop command.");
		const value = await this.rpc(
			{
				op: "desktop",
				action: "send",
				token: loan.token,
				tabId: loan.tabId,
				method: params.method,
				params: params.params as Record<string, unknown>,
				...(typeof params.sessionId === "string" ? { sessionId: params.sessionId } : {}),
			},
			loan.profile,
		);
		if (this.#loans.get(client.id) !== loan) throw new Error("Chrome control ended.");
		return { value };
	}
}
