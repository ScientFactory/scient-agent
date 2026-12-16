import { expect, it } from "bun:test";
import { DesktopBusyError, DesktopTabs, relayRpcError } from "../../src/scient/desktop-tabs";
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

function bridgeFixture(canCreate = false) {
	const bridge = new RelayBridge();
	const profileId = "chrome-" + Bun.SHA256.hash("p", "hex").slice(0, 32);
	const targetId =
		"PAGE" + Buffer.from(Bun.SHA256.hash("p/s", "hex"), "hex").toString("base64url").slice(0, 8) + ".42";
	const params = { profileId, targetId, grant: "g" };
	let fail = false;
	const ops: string[] = [];
	const requests: Record<string, unknown>[] = [];
	const create = { profileId, grant: "g", active: false, url: "https://journal.example/" };
	const createdId = targetId.replace(/\.42$/, ".43");
	const ext = {
		send(raw: string) {
			const rpc = JSON.parse(raw);
			if (rpc.t !== "rpc") return;
			ops.push(rpc.op);
			requests.push(rpc);
			const result =
				rpc.action === "profile"
					? { name: "Lab" }
					: rpc.action === "list"
						? { name: "Lab", identity: "p", session: "s", grant: "g", tabs: [] }
						: rpc.action === "create"
							? {
									tab: {
										tabId: 43,
										windowId: 1,
										url: "about:blank",
										active: false,
										pinned: false,
										groupId: -1,
										discarded: false,
										title: "",
									},
								}
							: rpc.action === "navigate"
								? { url: create.url, title: "" }
								: { url: "https://example.org", title: "Lab" };
			const ok = !fail;
			queueMicrotask(() =>
				bridge.extMessage(
					ext,
					JSON.stringify({
						t: "rpcResult",
						id: rpc.id,
						ok,
						result,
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
				...(canCreate ? { desktopCreate: true } : {}),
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
			disconnect: () => bridge.cdpClosed(id),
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
		create,
		createdId,
		requests,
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

it("reads only the extension's exact loan refusal as a loan, never Chrome's own errors", () => {
	expect(relayRpcError(DESKTOP_BUSY)).toBeInstanceOf(DesktopBusyError);
	expect(relayRpcError(DESKTOP_BUSY).message).toBe(DESKTOP_BUSY);
	for (const message of [`Cannot attach: ${DESKTOP_BUSY}`, "Another debugger is already attached", undefined])
		expect(relayRpcError(message)).not.toBeInstanceOf(DesktopBusyError);
	expect(relayRpcError(undefined).message).toBe("extension rpc failed");
});

it("advertises creation without open tabs only for capable extensions and keeps options session scoped", async () => {
	for (const supported of [false, true]) {
		const { connect, create, requests } = bridgeFixture(supported);
		const client = connect();
		expect((await client.call("Scient.list")).result).toEqual({
			profiles: [
				{ id: create.profileId, grant: "g", name: "Lab", tabs: [], ...(supported ? { canCreate: true } : {}) },
			],
		});
		const result = (await client.call("Scient.profiles")).result as {
			profiles: [{ id: string; profileId: string; name: string }];
		};
		const id = result.profiles[0].id;
		expect(id).not.toBe(create.profileId);
		expect(result.profiles).toEqual([{ id, profileId: create.profileId, name: "Lab" }]);
		expect((await client.call("Scient.options", { id: create.profileId })).error).toBeDefined();
		if (!supported) {
			expect((await client.call("Scient.create", create)).error).toBeDefined();
			expect(requests.map(req => req.action)).toEqual(["list", "profile"]);
		}
	}
});

it("reserves a fresh target before navigation, even with auto-attach, and only its creator can request close", async () => {
	const { connect, create, createdId, requests, params } = bridgeFixture(true);
	const agent = connect();
	await agent.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
	expect((await agent.call("Scient.create", create)).error).toBeDefined();
	const creator = connect();
	const creating = creator.call("Scient.create", create);
	const concurrent = creator.call("Scient.create", create);
	expect((await creating).result).toEqual({ targetId: createdId, url: create.url, title: "", userAgent: "test" });
	expect((await concurrent).error).toBeDefined();
	expect(connect(createdId).closed()).toBe(true);
	expect((await agent.call("Target.closeTarget", { targetId: createdId })).error).toBeDefined();
	expect((await connect().call("Scient.borrow", { ...params, targetId: createdId })).error).toBeDefined();
	expect((await creator.call("Scient.send", { method: "Page.enable" })).error).toBeUndefined();
	expect((await creator.call("Scient.release", { close: true })).result).toEqual({});
	const calls = requests.filter(req => req.op === "desktop");
	expect(calls.map(req => req.action)).toEqual(["create", "navigate", "send", "release"]);
	expect(calls[0]).toMatchObject({ identity: "p", session: "s", grant: "g", active: false, url: create.url });
	expect(calls.slice(1).every(req => req.token === calls[0]!.token && req.tabId === 43)).toBe(true);
	expect(calls.at(-1)?.close).toBe(true);
	expect(requests.filter(req => req.op !== "desktop" && req.tabId === 43)).toEqual([]);
});

it("never forwards close for an existing tab, an implicit release or a disconnected creator", async () => {
	for (const mode of ["existing", "implicit", "disconnect", "pending"]) {
		const { connect, requests, create, params } = bridgeFixture(true);
		const client = connect();
		if (mode === "pending") {
			const pending = client.call("Scient.create", create);
			client.disconnect();
			await pending;
			expect(requests.map(req => req.action)).toEqual(["create", "release"]);
		} else {
			const response =
				mode === "existing"
					? await client.call("Scient.borrow", params)
					: await client.call("Scient.create", create);
			expect(response.error).toBeUndefined();
			if (mode === "disconnect") client.disconnect();
			else await client.call("Scient.release", { close: mode === "existing" });
		}
		expect(requests.at(-1)?.action).toBe("release");
		expect(requests.at(-1)?.close).toBeUndefined();
		expect(requests.at(-1)?.abort).toBeUndefined();
	}
});

it("rejects an invalid create before contacting any extension", async () => {
	const { connect, create, requests } = bridgeFixture(true);
	for (const invalid of [
		{ profileId: "other" },
		{ grant: "" },
		{ url: "file:///tmp" },
		{ url: "https://" },
		{ active: 1 },
		{ active: undefined },
	]) {
		expect((await connect().call("Scient.create", { ...create, ...invalid })).error).toBeDefined();
	}
	expect(requests).toEqual([]);
});

it("refuses a pipelined creation while the same connection is acquiring a normal debugger session", async () => {
	const { connect, create, params, requests } = bridgeFixture(true);
	const client = connect();
	const attach = client.call("Target.attachToTarget", params);
	const loan = client.call("Scient.create", create);
	expect((await attach).error).toBeUndefined();
	expect((await loan).error).toBeDefined();
	expect(requests.map(req => req.op)).toEqual(["attach"]);
});
