import type { ExtToRelayMessage, RelayRpcRequest } from "../tools/browser/relay/protocol";

type Request = Extract<RelayRpcRequest, { op: "desktop" }>;
interface Client {
	id: number;
	socket: { send(raw: string): void; close(): void };
}
interface Profile {
	instanceId: string;
	code: string;
	socket: unknown;
	info: { desktopSession?: string; userAgent: string } | null;
}
interface Loan<P> {
	client: Client;
	profile: P;
	tabId: number;
	key: string;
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
const profileId = (identity: string) => "chrome-" + Bun.SHA256.hash(identity, "hex").slice(0, 32);

/** A socket holds at most one loan. The worker arbitrates with other native links for that tab. */
export class DesktopTabs<P extends Profile> {
	readonly #loans = new Map<number, Loan<P>>();
	constructor(
		private readonly profiles: () => Iterable<P>,
		private readonly rpc: (request: Request, profile: P) => Promise<unknown>,
		private readonly claimed: (key: string) => boolean,
		private readonly onReleaseError: (key: string) => void = () => {},
	) {}
	active(client: Client) {
		return this.#loans.has(client.id);
	}
	busy(key: string) {
		return [...this.#loans.values()].some(loan => loan.key === key);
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
	#release(loan: Loan<P>) {
		return this.rpc({ op: "desktop", action: "release", token: loan.token, tabId: loan.tabId }, loan.profile).catch(
			() => this.onReleaseError(loan.key),
		);
	}
	disconnect(client: Client) {
		const loan = this.#loans.get(client.id);
		if (!loan) return;
		this.#loans.delete(client.id);
		if (loan.ready) void this.#release(loan);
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
					return [{ id, name: result.name }];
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
		if (method === "Scient.borrow") {
			if (this.#loans.has(client.id)) throw new Error("This connection already has a tab.");
			const profile = profiles.find(p => profileId(p.instanceId) === params.profileId);
			const session = profile?.info?.desktopSession;
			const target = typeof params.targetId === "string" ? /^PAGE([\w-]+)\.(\d+)$/.exec(params.targetId) : null;
			if (typeof params.grant !== "string" || !target || !profile || !session || target[1] !== profile.code)
				throw new Error("Chrome target changed. List shared tabs again.");
			const tabId = Number(target[2]);
			const key = profile.code + ":" + tabId;
			if (this.claimed(key) || this.busy(key)) throw new Error("Another agent is using this tab.");
			const loan = { client, profile, tabId, key, token: crypto.randomUUID(), ready: false };
			this.#loans.set(client.id, loan);
			try {
				const tab = (await this.rpc(
					{
						op: "desktop",
						action: "borrow",
						tabId,
						token: loan.token,
						identity: profile.instanceId,
						grant: params.grant,
						session,
					},
					profile,
				)) as { title: string; url: string };
				if (this.#loans.get(client.id) !== loan || this.claimed(key)) throw new Error("Chrome control changed.");
				loan.ready = true;
				return { title: tab.title, url: tab.url, userAgent: profile.info?.userAgent };
			} catch (error) {
				if (this.#loans.get(client.id) === loan) this.#loans.delete(client.id);
				await this.#release(loan);
				throw error;
			}
		}
		const loan = this.#loans.get(client.id);
		if (!loan?.ready) throw new Error("No borrowed Chrome tab.");
		if (method === "Scient.release") {
			this.#loans.delete(client.id);
			await this.#release(loan);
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
