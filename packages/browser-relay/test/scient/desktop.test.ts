import { afterEach, beforeEach, expect, it } from "bun:test";
import { borrowed, deferBlank, endLoans, installDesktopSharing } from "../../extension/scient/desktop";
import { attachmentEnded } from "../../extension/worker/attachments";
import { ensureBrowserSession, ensureInstanceId } from "../../extension/worker/identity";
import { runRelayRpc } from "../../extension/worker/relay-rpc";
import { preserveChrome } from "../helpers/Ubrowserrel1";

function signal<Args extends unknown[]>() {
	const callbacks: ((...args: Args) => void)[] = [];
	return {
		addListener(callback: (...args: Args) => void) {
			callbacks.push(callback);
		},
		fire(...args: Args) {
			for (const callback of callbacks) callback(...args);
		},
	};
}

let seq = 100;
async function fixture() {
	const id = ++seq;
	const link = { open: true };
	const tab = {
		id,
		windowId: 7,
		url: "about:blank",
		active: false,
		incognito: false,
		discarded: false,
		pendingUrl: "",
		title: "",
	};
	const operations: string[] = [];
	const revoked: (number | undefined)[] = [];
	const onChanged = signal<[Record<string, unknown>, string]>();
	const onDetach = signal<[{ tabId: number }, string]>();
	const onUpdated = signal<[number, { url: string }, typeof tab]>();
	const onRemoved = signal<[number]>();
	const state = {
		grant: "grant",
		fail: "",
		windows: [
			{ id: 5, type: "normal", incognito: true, focused: true },
			{ id: 6, type: "popup", incognito: false, focused: true },
			{ id: 7, type: "normal", incognito: false, focused: false },
		],
		creating: () => Promise.resolve(),
		attaching: () => Promise.resolve(),
		navigating: () => Promise.resolve(),
	};
	function record(action: string) {
		operations.push(action);
		if (state.fail === action) throw new Error(action + " failed");
	}
	Reflect.set(globalThis, "chrome", {
		storage: {
			onChanged,
			local: {
				get: async () => ({
					scientDesktopProfile: { name: "Lab", grant: state.grant },
					relayInstanceId: "profile",
				}),
			},
			session: { get: async () => ({ relayBrowserSession: "run" }), set: async () => {}, remove: async () => {} },
		},
		windows: { getAll: async () => state.windows },
		tabs: {
			onUpdated,
			onRemoved,
			create: async (options: { windowId: number; url: string; active: boolean }) => {
				record("create");
				expect(options).toEqual({ windowId: 7, url: "about:blank", active: false });
				await state.creating();
				return { ...tab };
			},
			get: async () => ({ ...tab }),
			update: async (tabId: number, { url }: { url: string }) => {
				expect(tabId).toBe(id);
				record("navigate");
				await state.navigating();
				tab.pendingUrl = url;
				return { ...tab };
			},
			remove: async (tabId: number) => {
				expect(tabId).toBe(id);
				record("remove");
				onRemoved.fire(id);
				attachmentEnded(id);
			},
		},
		debugger: {
			onDetach,
			attach: async () => {
				record("attach");
				await state.attaching();
			},
			detach: async () => {
				record("detach");
				attachmentEnded(id);
			},
			sendCommand: async () => {
				record("send");
				return {};
			},
		},
	});
	installDesktopSharing(tabId => revoked.push(tabId));
	const auth = {
		op: "desktop",
		identity: await ensureInstanceId(),
		session: await ensureBrowserSession(),
		grant: "grant",
		token: "loan-" + id,
	} as const;
	const url = "https://journal.example/article";
	const create = { ...auth, action: "create", active: false, url } as const;
	const navigate = { op: "desktop", action: "navigate", tabId: id, token: auth.token } as const;
	const close = { op: "desktop", action: "release", tabId: id, token: auth.token, close: true } as const;
	const takeover = () => {
		attachmentEnded(id);
		onDetach.fire({ tabId: id }, "canceled_by_user");
	};
	const revoke = () => {
		state.grant = "";
		onChanged.fire({ scientDesktopProfile: {} }, "local");
	};
	const disconnect = () => {
		link.open = false;
		endLoans(link);
	};
	const commit = (url: string) => {
		tab.url = url;
		tab.pendingUrl = "";
		onUpdated.fire(id, { url }, tab);
	};
	return {
		id,
		tab,
		operations,
		revoked,
		state,
		link,
		create,
		navigate,
		close,
		auth,
		takeover,
		revoke,
		disconnect,
		commit,
	};
}
let restore: () => void;
beforeEach(() => {
	restore = preserveChrome();
});
afterEach(() => restore());

it("checks the current grant, profile, browser run, URL, active flag and normal window before opening", async () => {
	const { link, create, state, operations } = await fixture();
	for (const change of [
		{ grant: "stale" },
		{ identity: "other" },
		{ session: "other" },
		{ url: "chrome://settings" },
		{ url: "http://" },
	]) {
		await expect(runRelayRpc({ ...create, ...change }, link)).rejects.toThrow();
	}
	await expect(runRelayRpc({ ...create, active: "false" as unknown as boolean }, link)).rejects.toThrow();
	state.windows.pop();
	await expect(runRelayRpc(create, link)).rejects.toThrow("normal");
	state.grant = "";
	await expect(runRelayRpc(create, link)).rejects.toThrow("shared");
	expect(operations).toEqual([]);
});

it("owns the blank before publishing it or navigating, then restricts send and close to this loan", async () => {
	const { id, link, create, navigate, close, operations, state, commit } = await fixture();
	const announced: number[] = [];
	state.creating = async () => {
		for (const tabId of [id, id + 1]) {
			const announce = () => {
				if (!deferBlank(tabId, "about:blank", announce)) announced.push(tabId);
			};
			announce();
		}
	};
	expect(await runRelayRpc(create, link)).toMatchObject({ tab: { tabId: id, url: "about:blank" } });
	expect(announced).toEqual([id + 1]);
	expect(operations).toEqual(["create", "attach"]);
	commit("about:blank");
	await expect(runRelayRpc({ op: "attach", tabId: id }, { open: true })).rejects.toThrow("controls");
	await expect(runRelayRpc({ op: "removeTab", tabId: id }, { open: true })).rejects.toThrow("controls");
	expect(await runRelayRpc(navigate, link)).toEqual({ url: create.url, title: "" });
	commit(create.url);
	await runRelayRpc({ ...close, token: "another" }, link);
	await runRelayRpc(close, { open: true });
	await runRelayRpc({ op: "desktop", action: "send", token: create.token, tabId: id, method: "Page.enable" }, link);
	await runRelayRpc(close, link);
	await runRelayRpc(close, link);
	expect(operations).toEqual(["create", "attach", "navigate", "send", "remove"]);
	expect(borrowed(id)).toBe(false);
});

it("even a direct close request releases an existing tab and cannot close a reborrowed creation", async () => {
	const { link, create, navigate, close, commit, auth, id, operations } = await fixture();
	await runRelayRpc(create, link);
	await runRelayRpc(navigate, link);
	commit(create.url);
	await runRelayRpc({ ...close, close: false }, link);
	await runRelayRpc({ ...auth, action: "borrow", tabId: id, token: "new" }, link);
	await runRelayRpc(close, link);
	expect(borrowed(id)).toBe(true);
	await runRelayRpc({ ...close, token: "new" }, link);
	expect(borrowed(id)).toBe(false);
	expect(operations).toEqual(["create", "attach", "navigate", "detach", "attach", "detach"]);
});

it("takeover, revocation, disconnect and non-web navigation leave the created tab open", async () => {
	for (const action of ["takeover", "revoke", "disconnect", "restricted"] as const) {
		const f = await fixture();
		await runRelayRpc(f.create, f.link);
		await runRelayRpc(f.navigate, f.link);
		if (action === "restricted") f.commit("chrome://settings");
		else f[action]();
		await runRelayRpc(f.close, f.link);
		expect(borrowed(f.id)).toBe(false);
		expect(f.operations).not.toContain("remove");
		if (action !== "disconnect") expect(f.revoked).toEqual([action === "revoke" ? undefined : f.id]);
	}
});

it("cleans up an unclaimed blank after attach or navigation fails, with no removal after takeover", async () => {
	for (const action of ["attach", "navigate", "takeover", "revoke", "disconnect", "changed"] as const) {
		const f = await fixture();
		f.state.fail = action === "attach" ? "attach" : "navigate";
		if (action === "takeover" || action === "revoke" || action === "disconnect")
			f.state.attaching = async () => f[action]();
		if (action === "changed")
			f.state.attaching = async () => {
				f.tab.pendingUrl = "https://user.example/";
			};
		const open = async () => {
			await runRelayRpc(f.create, f.link);
			await runRelayRpc(f.navigate, f.link);
		};
		await expect(open()).rejects.toThrow();
		expect(f.operations.includes("remove")).toBe(action === "attach" || action === "navigate");
		expect(borrowed(f.id)).toBe(false);
	}
});

it("a lost creation reply can be released by token, without closing or navigating after disconnect", async () => {
	const f = await fixture();
	f.state.attaching = async () => {
		void runRelayRpc({ op: "desktop", action: "release", token: f.create.token }, f.link);
	};
	await expect(runRelayRpc(f.create, f.link)).rejects.toThrow();
	expect(borrowed(f.id)).toBe(false);
	expect(f.operations).not.toContain("remove");
	expect(f.operations).not.toContain("navigate");
});

it("does not attempt a second close if Chrome refuses the first", async () => {
	const f = await fixture();
	await runRelayRpc(f.create, f.link);
	await runRelayRpc(f.navigate, f.link);
	f.state.fail = "remove";
	await expect(runRelayRpc(f.close, f.link)).rejects.toThrow("remove failed");
	await runRelayRpc(f.close, f.link);
	expect(f.operations.filter(op => op === "remove")).toHaveLength(1);
	expect(borrowed(f.id)).toBe(false);
});

it("cleans up a late blank after timeout but never after a client disconnect or revoked grant", async () => {
	for (const action of ["timeout", "disconnect", "revoke"] as const) {
		const f = await fixture();
		f.state.creating = async () => {
			await runRelayRpc(
				{ op: "desktop", action: "release", token: f.create.token, abort: action !== "disconnect" },
				f.link,
			);
			if (action === "revoke") f.revoke();
		};
		await expect(runRelayRpc(f.create, f.link)).rejects.toThrow();
		expect(f.operations.includes("remove")).toBe(action === "timeout");
		expect(f.operations).not.toContain("navigate");
		expect(borrowed(f.id)).toBe(false);
	}
});
