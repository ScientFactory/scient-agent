import type { RelayRpcRequest } from "../../../coding-agent/src/tools/browser/relay/protocol";
import { attachTab, detachTab, debuggerBusy } from "../worker/attachments";
import type { RelayLink } from "../worker/relay";
import { ensureBrowserSession, ensureInstanceId } from "../worker/identity";

type Request = Extract<RelayRpcRequest, { op: "desktop" }>;
type Loan = { origin: RelayLink; token: string; open: boolean; grant: string };
const loans = new Map<number, Loan>();
const held = new Set<number>();
// Persist the user's stop across service worker suspension. A new grant permits the tab again.
const holdKey = (id: number) => "scientDesktopStop-" + id;
const key = "scientDesktopProfile";
let revision = 0;

export function borrowed(tabId: number) {
	return loans.has(tabId);
}

async function release(tabId: number, loan: Loan, detached = false) {
	if (loans.get(tabId) !== loan) return;
	loans.delete(tabId);
	loan.open = false;
	if (!detached) await detachTab(tabId, loan).catch(() => {});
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
		if (loan && (change.url !== undefined || change.discarded) && !eligible(tab)) {
			void release(id, loan);
			changed(id);
		}
	});
	chrome.tabs.onRemoved.addListener(id => {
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

export async function desktopRequest(req: Request, origin: RelayLink) {
	if (req.action === "release") {
		const loan = loans.get(req.tabId);
		if (loan?.origin === origin && loan.token === req.token) await release(req.tabId, loan);
		return {};
	}
	if (req.action === "send") {
		const loan = loans.get(req.tabId);
		if (!origin.open || !loan || loan.origin !== origin || !loan.open || loan.token !== req.token)
			throw new Error("Chrome control ended.");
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
		if (!origin.open || req.identity !== identity || req.session !== session) throw new Error("Chrome profile changed.");
		if (req.action === "options") {
			await chrome.runtime.openOptionsPage();
			return {};
		}
		const saved = (await chrome.storage.local.get(key))[key] as { name?: unknown; grant?: unknown } | undefined;
		return { name: typeof saved?.grant === "string" && typeof saved.name === "string" ? saved.name : null };
	}
	const epoch = revision;
	const { name, grant } =
		((await chrome.storage.local.get(key))[key] as { name?: unknown; grant?: unknown } | undefined) ?? {};
	if (typeof grant !== "string" || typeof name !== "string" || !name.trim() || epoch !== revision || !origin.open)
		throw new Error("This profile is not shared with Scient Desktop.");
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
	const loan = { origin, token: req.token, open: true, grant };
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
