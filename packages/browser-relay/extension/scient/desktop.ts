import { desktopWebUrl, type RelayRpcRequest } from "../../../coding-agent/src/tools/browser/relay/protocol";
import { attachTab, debuggerBusy, detachTab } from "../worker/attachments";
import { ensureBrowserSession, ensureInstanceId } from "../worker/identity";
import type { RelayLink } from "../worker/relay";
import { snapshot } from "../worker/tabs";

type Request = Extract<RelayRpcRequest, { op: "desktop" }>;
interface Loan {
	origin: RelayLink;
	token: string;
	open: boolean;
	grant: string;
	// Only the create path supplies a destination. An initial blank may commit after attach.
	destination?: string;
	blank?: boolean;
	navigating?: boolean;
	ready: boolean;
	aborted?: boolean;
}
const loans = new Map<number, Loan>();
const creating = new Map<string, Loan>();
const held = new Set<number>();
// Persist the user's stop across service worker suspension. A new grant permits the tab again.
const holdKey = (id: number) => "scientDesktopStop-" + id;
const key = "scientDesktopProfile";
let revision = 0;

export function borrowed(tabId: number) {
	return loans.has(tabId);
}

// onCreated can precede the tabs.create callback. Keep auto-attach off the new blank until
// we know its id, then replay concurrent unrelated events in order.
let opening = 0;
const deferred = new Map<number, (() => void)[]>();
export function deferBlank(tabId: number, url: string, send: () => void) {
	if (loans.get(tabId)?.blank && (!url || url === "about:blank")) return true;
	if (!opening || (url && url !== "about:blank" && !deferred.has(tabId))) return false;
	const queue = deferred.get(tabId) ?? [];
	queue.push(send);
	deferred.set(tabId, queue);
	return true;
}

async function release(tabId: number, loan: Loan, detached = false) {
	if (loans.get(tabId) !== loan) return;
	loans.delete(tabId);
	loan.open = false;
	if (!detached) await detachTab(tabId, loan).catch(() => {});
}

function owns(tabId: number, loan: Loan) {
	return loan.open && loan.origin.open && loans.get(tabId) === loan;
}

function freshBlank(tab: chrome.tabs.Tab) {
	return (
		!tab.incognito &&
		!tab.discarded &&
		(!tab.url || tab.url === "about:blank") &&
		(!tab.pendingUrl || tab.pendingUrl === "about:blank")
	);
}

async function closeOwned(tabId: number, loan: Loan, failed = false) {
	try {
		if (!loan.destination) return;
		if (failed) {
			if (loan.ready || !loan.blank) return;
			const tab = await chrome.tabs.get(tabId);
			if (!freshBlank(tab)) return;
		}
		// No detach, retry, or asynchronous work between the ownership check and remove.
		if (!owns(tabId, loan)) return;
		loan.open = false;
		await chrome.tabs.remove(tabId);
	} finally {
		await release(tabId, loan);
	}
}

export function endLoans(origin: RelayLink) {
	for (const [tabId, loan] of loans) if (loan.origin === origin) void release(tabId, loan);
}

export function installDesktopSharing(changed: (tabId?: number) => void) {
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area !== "local" || !(key in changes)) return;
		revision++;
		for (const [id, loan] of loans) void release(id, loan);
		held.clear();
		changed();
	});
	chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
		if (tabId === undefined) return;
		const loan = loans.get(tabId);
		if (!loan) return;
		if (reason === "canceled_by_user") {
			held.add(tabId);
			void chrome.storage.session.set({ [holdKey(tabId)]: loan.grant });
		}
		void release(tabId, loan, true);
		changed(tabId);
	});
	chrome.tabs.onUpdated.addListener((id, change, tab) => {
		const loan = loans.get(id);
		if (!loan || (change.url === undefined && !change.discarded)) return;
		// Chrome can report the initial commit with the requested page already pending.
		if (loan.blank && !tab.incognito && !tab.discarded && tab.url === "about:blank") return;
		if (!eligible(tab) || (loan.blank && !loan.navigating)) {
			void release(id, loan);
			changed(id);
		} else {
			loan.blank = false;
		}
	});
	chrome.tabs.onRemoved.addListener(id => {
		deferred.delete(id);
		if (held.delete(id)) void chrome.storage.session.remove(holdKey(id));
		const loan = loans.get(id);
		if (loan) void release(id, loan, true);
	});
}

function eligible(tab: chrome.tabs.Tab) {
	return (
		tab.id !== undefined &&
		!held.has(tab.id) &&
		!tab.incognito &&
		!tab.discarded &&
		/^https?:\/\//i.test(tab.url ?? "")
	);
}

async function sharedProfile(origin: RelayLink, epoch: number) {
	const { name, grant } =
		((await chrome.storage.local.get(key))[key] as { name?: unknown; grant?: unknown } | undefined) ?? {};
	if (
		typeof grant !== "string" ||
		!grant ||
		typeof name !== "string" ||
		!name.trim() ||
		epoch !== revision ||
		!origin.open
	)
		throw new Error("This profile is not shared with Scient Desktop.");
	return { name, grant };
}

async function create(req: Extract<Request, { action: "create" }>, origin: RelayLink) {
	const epoch = revision;
	const destination = desktopWebUrl(req.url);
	if (typeof req.active !== "boolean") throw new Error("Expected active to be a boolean.");
	const loan: Loan = {
		origin,
		token: req.token,
		open: true,
		grant: req.grant,
		destination,
		blank: true,
		ready: false,
	};
	creating.set(req.token, loan);
	try {
		const { grant } = await sharedProfile(origin, epoch);
		if (
			grant !== req.grant ||
			req.identity !== (await ensureInstanceId()) ||
			req.session !== (await ensureBrowserSession())
		)
			throw new Error("Chrome sharing changed.");
		const windows = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter(
			win => win.type === "normal" && !win.incognito && win.id !== undefined,
		);
		const windowId = (windows.find(win => win.focused) ?? windows[0])?.id;
		if (windowId === undefined) throw new Error("Open a normal Chrome window in this profile.");
		if (!loan.open || loan.aborted || !origin.open || epoch !== revision) throw new Error("Chrome sharing changed.");
		let tab: chrome.tabs.Tab;
		opening++;
		try {
			tab = await chrome.tabs.create({ windowId, active: req.active, url: "about:blank" });
			if (!loan.open || !origin.open || epoch !== revision) throw new Error("Chrome sharing changed.");
			if (
				tab.id === undefined ||
				tab.windowId !== windowId ||
				!freshBlank(tab) ||
				loans.has(tab.id) ||
				debuggerBusy(tab.id)
			)
				throw new Error("New Chrome tab unavailable.");
			deferred.delete(tab.id);
			loans.set(tab.id, loan);
		} finally {
			if (--opening === 0) {
				const queued = [...deferred.values()];
				deferred.clear();
				for (const events of queued) for (const send of events) send();
			}
		}
		const tabId = tab.id;
		try {
			if (loan.aborted) throw new Error("Chrome creation timed out.");
			await attachTab(tabId, loan, () => chrome.debugger.attach({ tabId }, "1.3"));
			if (!owns(tabId, loan)) throw new Error("Chrome control ended.");
			return { tab: snapshot(tab) };
		} catch (error) {
			await closeOwned(tabId, loan, true).catch(() => {});
			throw error;
		}
	} finally {
		creating.delete(req.token);
	}
}

async function navigate(tabId: number, loan: Loan) {
	if (!loan.destination || loan.navigating || !loan.blank) throw new Error("No new Chrome tab.");
	try {
		const before = await chrome.tabs.get(tabId);
		if (!owns(tabId, loan) || loan.navigating || !freshBlank(before)) throw new Error("Chrome control changed.");
		loan.navigating = true;
		const tab = await chrome.tabs.update(tabId, { url: loan.destination });
		if (!owns(tabId, loan) || !tab || tab.id !== tabId || tab.incognito || tab.discarded)
			throw new Error("Chrome control ended.");
		loan.ready = true;
		return { title: tab.title ?? "", url: eligible(tab) ? tab.url : loan.destination };
	} catch (error) {
		await closeOwned(tabId, loan, true).catch(() => {});
		throw error;
	}
}

export async function desktopRequest(req: Request, origin: RelayLink) {
	if (req.action === "create") return create(req, origin);
	if (req.action === "release") {
		// A client can disconnect or time out before the create response supplies a tab id.
		const pending = creating.get(req.token);
		const tabId = req.tabId ?? [...loans].find(([, loan]) => loan.token === req.token && loan.origin === origin)?.[0];
		if (tabId === undefined) {
			if (pending?.origin === origin) {
				if (req.abort === true) pending.aborted = true;
				else pending.open = false;
			}
			return {};
		}
		const loan = loans.get(tabId);
		if (loan?.origin === origin && loan.token === req.token) {
			if (loan.destination && req.close === true && loan.ready) await closeOwned(tabId, loan);
			else if (loan.destination && req.abort === true && !loan.ready) await closeOwned(tabId, loan, true);
			else await release(tabId, loan);
		}
		return {};
	}
	if (req.action === "send" || req.action === "navigate") {
		const loan = loans.get(req.tabId);
		if (!origin.open || !loan || loan.origin !== origin || !loan.open || loan.token !== req.token)
			throw new Error("Chrome control ended.");
		if (req.action === "navigate") return navigate(req.tabId, loan);
		if (!loan.ready) throw new Error("Chrome control pending.");
		return await chrome.debugger.sendCommand(
			{ tabId: req.tabId, ...(req.sessionId ? { sessionId: req.sessionId } : {}) },
			req.method,
			req.params,
		);
	}
	// Settings can open Chrome's consent page but cannot change the grant or inspect tabs.
	if (req.action === "options" || req.action === "profile") {
		const identity = await ensureInstanceId();
		const session = await ensureBrowserSession();
		if (!origin.open || req.identity !== identity || req.session !== session)
			throw new Error("Chrome profile changed.");
		if (req.action === "options") {
			await chrome.runtime.openOptionsPage();
			return {};
		}
		const saved = await sharedProfile(origin, revision).catch(() => null);
		return { name: saved?.name ?? null };
	}
	const epoch = revision;
	const { name, grant } = await sharedProfile(origin, epoch);
	const identity = await ensureInstanceId();
	const session = await ensureBrowserSession();
	if (req.action === "list") {
		const tabs = await chrome.tabs.query({});
		const stops = await chrome.storage.session.get(tabs.map(tab => holdKey(tab.id!)));
		if (epoch !== revision || !origin.open) throw new Error("Chrome sharing changed.");
		return {
			name: name.slice(0, 48),
			grant,
			identity,
			session,
			tabs: tabs
				.filter(tab => eligible(tab) && stops[holdKey(tab.id!)] !== grant)
				.map(tab => ({ id: tab.id, url: tab.url, title: tab.title, active: tab.active, windowId: tab.windowId })),
		};
	}
	const tab = await chrome.tabs.get(req.tabId);
	const stop = holdKey(req.tabId);
	if (req.grant !== grant || (await chrome.storage.session.get(stop))[stop] === grant)
		throw new Error("Chrome sharing changed.");
	if (!origin.open || epoch !== revision || !eligible(tab) || identity !== req.identity || session !== req.session)
		throw new Error("Chrome tab is no longer available.");
	if (loans.has(req.tabId) || debuggerBusy(req.tabId)) throw new Error("This tab is busy in another session.");
	const loan = { origin, token: req.token, open: true, grant, ready: true };
	loans.set(req.tabId, loan);
	try {
		await attachTab(req.tabId, loan, () => chrome.debugger.attach({ tabId: req.tabId }, "1.3"));
		if (!loan.open || !origin.open || epoch !== revision) throw new Error("Chrome control ended.");
		return { title: tab.title ?? "", url: tab.url ?? "" };
	} catch (error) {
		await release(req.tabId, loan);
		throw error;
	}
}
