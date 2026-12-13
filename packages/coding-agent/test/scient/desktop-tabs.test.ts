import { expect, it } from "bun:test";
import { DesktopTabs } from "../../src/scient/desktop-tabs";
import { RelayBridge } from "../../src/tools/browser/relay/bridge";
import { DESKTOP_BUSY } from "../../src/tools/browser/relay/protocol";
function fixture() {
	const profile = {
		instanceId: "university",
		code: "Abc12",
		socket: {},
		info: { desktopSession: "first", userAgent: "Test" },
	};
	let claimed = false;
	const calls: string[] = [];
	const ended: number[] = [];
	const client = (id: number) => ({
		id,
		socket: {
			send: () => {},
			close: () => {
				ended.push(id);
			},
		},
	});
	const tabs = new DesktopTabs(
		() => [profile],
		async req => {
			calls.push(req.action);
			if (req.action === "profile") return { name: null };
			if (req.action === "list")
				return {
					name: "Lab",
					grant: "g",
					identity: profile.instanceId,
					session: "first",
					tabs: [{ id: 42, title: "Journal", url: "https://journal.example", windowId: 1, active: true }],
				};
			return { url: "https://journal.example", title: "Journal" };
		},
		() => claimed,
	);
	const first = client(1),
		second = client(2);
	const list = async () => {
		const { profiles } = (await tabs.command(first, "Scient.list", {})) as {
			profiles: { id: string; tabs: { targetId: string }[] }[];
		};
		return { grant: "g", profileId: profiles[0]!.id, targetId: profiles[0]!.tabs[0]!.targetId };
	};
	return {
		tabs,
		first,
		second,
		list,
		calls,
		ended,
		profile,
		claim: () => {
			claimed = true;
		},
	};
}
it("opens consent for the same browser run without listing tabs or granting access", async () => {
	const { tabs, first, calls, profile } = fixture();
	const result = await tabs.command(first, "Scient.profiles", {});
	const [{ id }] = result.profiles as [{ id: string }];
	expect(result).toEqual({ profiles: [{ id, name: null }] });
	expect(id).not.toContain(profile.instanceId);
	await expect(tabs.command(first, "Scient.options", { id })).resolves.toEqual({ opened: true });
	expect(tabs.active(first)).toBe(false);
	profile.info.desktopSession = "restarted";
	await expect(tabs.command(first, "Scient.options", { id })).rejects.toThrow("changed");
	expect(calls).toEqual(["profile", "options"]);
});

it("does not lend a different profile or browser run, or a claimed Agent tab", async () => {
	const { tabs, first, list, calls, claim } = fixture();
	const target = await list();
	await expect(tabs.command(first, "Scient.borrow", { ...target, profileId: "other" })).rejects.toThrow("changed");
	await expect(tabs.command(first, "Scient.borrow", { ...target, targetId: "PAGEold.42" })).rejects.toThrow("changed");
	claim();
	await expect(tabs.command(first, "Scient.borrow", target)).rejects.toThrow("Another agent");
	expect(calls).toEqual(["list"]);
});
it("one writer, explicit release, fresh borrower, revoked socket cannot issue commands", async () => {
	const { tabs, first, second, list, ended, profile, calls } = fixture();
	const target = await list();
	await tabs.command(first, "Scient.borrow", target);
	await expect(tabs.command(second, "Scient.borrow", target)).rejects.toThrow("Another agent");
	await tabs.command(first, "Scient.release", {});
	await tabs.command(second, "Scient.borrow", target);
	tabs.revoke(profile.instanceId, 17);
	expect(ended).toEqual([]);
	tabs.revoke(profile.instanceId, 42);
	expect(ended).toEqual([2]);
	await expect(tabs.command(second, "Scient.send", { method: "Page.reload" })).rejects.toThrow("No borrowed");
	expect(calls).toEqual(["list", "borrow", "release", "borrow"]);
});
it("disconnect releases only the caller's tab and never requests a close", async () => {
	const { tabs, first, second, list, calls } = fixture();
	await tabs.command(first, "Scient.borrow", await list());
	tabs.disconnect(second);
	tabs.disconnect(first);
	tabs.disconnect(first);
	expect(calls).toEqual(["list", "borrow", "release"]);
});

function bridgeFixture() {
	const bridge = new RelayBridge();
	const profileId = "chrome-" + Bun.SHA256.hash("p", "hex").slice(0, 32);
	const targetId =
		"PAGE" + Buffer.from(Bun.SHA256.hash("p/s", "hex"), "hex").toString("base64url").slice(0, 8) + ".42";
	const params = { profileId, targetId, grant: "g" };
	let fail = false;
	const ops: string[] = [];
	const ext = {
		send(raw: string) {
			const rpc = JSON.parse(raw);
			if (rpc.t !== "rpc") return;
			ops.push(rpc.op);
			const ok = !fail;
			queueMicrotask(() =>
				bridge.extMessage(
					ext,
					JSON.stringify({
						t: "rpcResult",
						id: rpc.id,
						ok,
						result: { url: "https://example.org", title: "Lab" },
						error: DESKTOP_BUSY,
					}),
				),
			);
		},
		close() {},
	};
	const hello = () => {
		bridge.extConnected(ext);
		bridge.extMessage(
			ext,
			JSON.stringify({
				t: "hello",
				instanceId: "p",
				browserSession: "s",
				desktopSharing: true,
				userAgent: "test",
				browserVersion: "Chrome/151",
				discardedTabsProtocol: 1,
				tabs: [
					{
						tabId: 42,
						title: "Lab",
						url: "https://example.org",
						active: true,
						discarded: false,
						windowId: 1,
						pinned: false,
						groupId: -1,
					},
				],
				attachedTabIds: [],
			}),
		);
	};
	hello();
	function connect(claim?: string) {
		const messages: Record<string, unknown>[] = [];
		let closed = false;
		const id = bridge.cdpConnected(
			{
				send(raw) {
					messages.push(JSON.parse(raw));
				},
				close() {
					closed = true;
				},
			},
			claim,
		);
		let seq = 0;
		return {
			closed: () => closed,
			messages,
			async call(method: string, params: Record<string, unknown> = {}) {
				const number = ++seq;
				bridge.cdpMessage(id, JSON.stringify({ id: number, method, params }));
				await Bun.sleep(0);
				const answer = messages.find(message => message.id === number);
				if (!answer) throw new Error("Missing answer to " + method);
				return answer;
			},
		};
	}
	return {
		connect,
		params,
		ops,
		fail(value: boolean) {
			fail = value;
		},
		reconnect() {
			bridge.extClosed(ext);
			hello();
		},
	};
}

it("refuses a loan on an unclaimed debugger connection, including auto-attach", async () => {
	const { connect, params } = bridgeFixture();
	const agent = connect();
	expect((await agent.call("Target.setAutoAttach", { autoAttach: true, flatten: true })).error).toBeUndefined();
	expect((await connect().call("Scient.borrow", params)).error).toBeDefined();
	expect((await agent.call("Scient.borrow", params)).error).toBeDefined();
});

it("prevents competing claims, attach and delayed close without poisoning the tab", async () => {
	const { connect, params, ops, reconnect } = bridgeFixture();
	const desktop = connect(),
		agent = connect();
	expect((await desktop.call("Scient.borrow", params)).error).toBeUndefined();
	expect(connect(params.targetId).closed()).toBe(true);
	expect((await agent.call("Target.attachToTarget", params)).error).toBeDefined();
	expect((await agent.call("Target.closeTarget", params)).error).toBeDefined();
	expect((await desktop.call("Target.closeTarget", params)).error).toBeDefined();
	await desktop.call("Scient.release");
	expect((await agent.call("Target.attachToTarget", params)).error).toBeUndefined();
	reconnect();
	expect(ops).not.toContain("removeTab");
});

it("an extension busy reply never becomes a permanent refusal or a close on reconnect", async () => {
	const { connect, params, ops, reconnect, fail } = bridgeFixture();
	const agent = connect();
	fail(true);
	expect((await agent.call("Target.attachToTarget", params)).error).toBeDefined();
	expect((await agent.call("Target.closeTarget", params)).error).toBeDefined();
	fail(false);
	expect((await agent.call("Target.attachToTarget", params)).error).toBeUndefined();
	reconnect();
	expect(ops.filter(op => op === "removeTab")).toHaveLength(1);
});
