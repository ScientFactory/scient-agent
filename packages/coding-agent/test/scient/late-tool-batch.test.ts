import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	applyLateTools,
	type LateToolEntry,
	type LateToolHost,
} from "@oh-my-pi/pi-coding-agent/scient/late-tool-batch";
import { createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "../helpers/sdk-bare-session";

const connectorTool = (name: string) => ({
	name,
	label: name,
	description: `${name} connector tool`,
	parameters: type({}),
	mcpServerName: "Connector",
	mcpToolName: name,
	async execute() {
		return { content: [{ type: "text" as const, text: name }] };
	},
});

/** A tool whose description throws when the roster is described. */
const undescribed = (name: string) =>
	Object.defineProperty(connectorTool(name), "description", {
		enumerable: true,
		get(): string {
			throw new Error("no description");
		},
	});

describe("late extension tools in a live session", () => {
	let dir!: string;
	let modelRegistry!: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "scient-late-tools-"));
		modelRegistry = new ModelRegistry(await discoverAuthStorage(dir));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		modelRegistry.authStorage.close();
		removeSyncWithRetries(dir);
	});

	const open = async (extension: ExtensionFactory, settings: Settings, onRender?: () => void) => {
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: dir,
			agentDir: dir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			rules: [],
			workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			extensions: [extension],
			systemPrompt: defaultPrompt => {
				onRender?.();
				return defaultPrompt;
			},
		});
		sessions.push(session);
		return session;
	};

	/** Registers from outside any handler, as a connector listing that arrives after startup does. */
	const openWithApi = async (settings = Settings.isolated()) => {
		let api: ExtensionAPI | undefined;
		const session = await open(pi => {
			api = pi;
		}, settings);
		const errors: string[] = [];
		session.extensionRunner?.onError(error => void errors.push(error.error));
		const presented: string[][] = [];
		const original = session.setActiveToolPresentation.bind(session);
		vi.spyOn(session, "setActiveToolPresentation").mockImplementation((names, mounted, signal) => {
			presented.push(names);
			return original(names, mounted, signal);
		});
		const settled = () => session.runToolRegistryMutation(async () => {});
		return { session, api: api!, presented, errors, settled };
	};

	it("applies the roster once for a connector listing of any size", async () => {
		const { session, api, presented } = await openWithApi();
		const names = Array.from({ length: 200 }, (_, index) => `connector_tool_${index}`);
		for (const name of names) api.registerTool(connectorTool(name));
		await session.runToolRegistryMutation(async () => {});

		expect(presented).toHaveLength(1);
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(names));
		expect(session.getMountedToolCommandNames()).toEqual(expect.arrayContaining(names));
	});

	it("applies the roster once for a listing that arrives while the session is being built", async () => {
		const names = Array.from({ length: 50 }, (_, index) => `early_tool_${index}`);
		const applied = vi.spyOn(AgentSession.prototype, "setActiveToolPresentation");
		let api: ExtensionAPI | undefined;
		// The prompt is first rendered after the initial tools are read and before late ones are heard.
		const session = await open(
			pi => {
				api = pi;
			},
			Settings.isolated(),
			() => {
				for (const name of names.splice(0)) api?.registerTool(connectorTool(name));
			},
		);
		expect(applied).toHaveBeenCalledTimes(1);
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(["early_tool_0", "early_tool_49"]));
	});

	it("keeps a selection made between two registrations in its place", async () => {
		const { session, api } = await openWithApi();
		api.registerTool(connectorTool("before_selection"));
		const selected = session.setActiveToolPresentation(["read", "bash"], []);
		api.registerTool(connectorTool("after_selection"));
		await selected;
		await session.runToolRegistryMutation(async () => {});

		expect(session.getEnabledToolNames()).toContain("after_selection");
		expect(session.getEnabledToolNames()).not.toContain("before_selection");
	});

	it("installs a tool registered inside a running roster change without waiting for that change", async () => {
		const { session, api } = await openWithApi();
		api.registerTool(connectorTool("queued_tool"));
		await session.runToolRegistryMutation(async () => {
			api.registerTool(connectorTool("nested_tool"));
			await Bun.sleep(0);
		});
		await session.runToolRegistryMutation(async () => {});
		expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(["queued_tool", "nested_tool"]));
	});

	it("deactivates a tool a hidden replacement takes over under its canonical name", async () => {
		const { session, api, settled } = await openWithApi();
		// `search` is an older name of `grep`, so the first registration enables `grep`.
		api.registerTool({ ...connectorTool("search"), loadMode: "essential" });
		api.registerTool({ ...connectorTool("grep"), hidden: true });
		await settled();
		expect(session.getEnabledToolNames()).not.toContain("grep");
		expect(session.getActiveToolNames()).not.toContain("grep");
	});

	it("leaves out of the roster a tool that cannot be described", async () => {
		const { session, api, errors, settled } = await openWithApi();
		api.registerTool({ ...connectorTool("described_tool"), loadMode: "essential" });
		api.registerTool(Object.assign(undescribed("undescribed_tool"), { loadMode: "essential" as const }));
		await settled();
		expect(session.getEnabledToolNames()).toContain("described_tool");
		expect(session.getEnabledToolNames()).not.toContain("undescribed_tool");
		expect(session.getToolByName("undescribed_tool")).toBeUndefined();
		expect(errors).toContain("no description");
	});

	it("leaves out a tool command that cannot be described, and keeps the one before it", async () => {
		const { session, api, errors, settled } = await openWithApi();
		api.registerTool(connectorTool("described_command"));
		api.registerTool(undescribed("undescribed_command"));
		await settled();
		for (const names of [session.getEnabledToolNames(), session.getMountedToolCommandNames()]) {
			expect(names).toContain("described_command");
			expect(names).not.toContain("undescribed_command");
		}
		expect(errors).toEqual(["no description"]);
	});

	it("reports a tool that cannot be applied although a valid one replaces it right away", async () => {
		const { session, api, errors, settled } = await openWithApi();
		api.registerTool(undescribed("repaired_tool"));
		api.registerTool({ ...connectorTool("repaired_tool"), label: "Repaired" });
		await settled();
		expect(errors).toEqual(["no description"]);
		expect(session.getToolByName("repaired_tool")?.label).toBe("Repaired");
		expect(session.getEnabledToolNames()).toContain("repaired_tool");
	});

	it("presents a tool as it would one at a time when a built-in is replaced after it", async () => {
		const present = async (together: boolean) => {
			const { session, api, settled } = await openWithApi(Settings.isolated({ "mcp.evalNamespaces": true }));
			api.registerTool(connectorTool("namespaced_tool"));
			if (!together) await settled();
			api.registerTool({ ...connectorTool("eval"), hidden: true });
			await settled();
			return { active: session.getActiveToolNames(), mounted: session.getMountedToolCommandNames() };
		};
		expect(await present(true)).toEqual(await present(false));
	});
});

describe("a run of late tools that fails", () => {
	type RecordedEntry = LateToolEntry & { settled: boolean; failure?: { readonly error: unknown } };

	/** A registry whose roster change throws while it holds a tool `refuses` names. */
	const harness = (refuses: (names: string[], signal?: AbortSignal) => unknown, refreshFailure?: Error) => {
		const registry = new Set<string>();
		let enabled: string[] = [];
		const attempts: string[][] = [];
		const host: LateToolHost = {
			getEnabledToolNames: () => enabled,
			getMountedToolCommandNames: () => [],
			async setActiveToolPresentation(names, _mounted, signal) {
				attempts.push(names);
				const refusal = refuses(names, signal);
				if (refusal) throw refusal;
				enabled = names;
			},
			async proposeHeadRefresh() {
				if (refreshFailure) throw refreshFailure;
			},
		};
		const apply = (entries: LateToolEntry[]) => applyLateTools(entries, host);
		const entry = (name: string, signal = new AbortController().signal): RecordedEntry => ({
			replaces: () => registry.has(name),
			signal,
			settled: false,
			settle(failure) {
				this.settled = true;
				this.failure = failure;
			},
			install(stage) {
				registry.add(name);
				stage.onUndo(() => registry.delete(name));
				stage.present([...stage.enabled, name], stage.mounted);
			},
		});
		return { apply, entry, registry, attempts, enabled: () => enabled };
	};

	it("drops only the tool that cannot be applied, in few attempts", async () => {
		const refusal = new Error("bad schema");
		const { apply, entry, registry, attempts, enabled } = harness(names => names.includes("tool_37") && refusal);
		const entries = Array.from({ length: 256 }, (_, index) => entry(`tool_${index}`));
		await apply(entries);

		expect(entries.flatMap((item, index) => (item.failure ? [[index, item.failure.error]] : []))).toEqual([
			[37, refusal],
		]);
		expect(enabled()).toHaveLength(255);
		expect([...registry].sort()).toEqual([...enabled()].sort());
		// Halving finds it: two attempts per level at most, not one per tool.
		expect(attempts.length).toBeLessThanOrEqual(17);
	});

	it("applies the rest together when one registration's deadline passes", async () => {
		const expired = new AbortController();
		const { apply, entry, attempts, enabled } = harness((names, signal) => {
			if (!names.includes("slow")) return undefined;
			expired.abort(new Error("deadline"));
			return signal?.reason;
		});
		const entries = [entry("a"), entry("slow", expired.signal), entry("b")];
		await apply(entries);

		expect(entries.map(item => (item.failure?.error as Error | undefined)?.message)).toEqual([
			undefined,
			"deadline",
			undefined,
		]);
		expect(attempts).toEqual([
			["a", "slow", "b"],
			["a", "b"],
		]);
		expect(enabled()).toEqual(["a", "b"]);
	});

	it("reports each tool that applied before retrying one that did not", async () => {
		const { apply, entry } = harness(names => names.includes("bad") && new Error("bad schema"));
		const good = entry("good");
		const bad = entry("bad");
		const goodSettled: boolean[] = [];
		await apply([
			good,
			{
				...bad,
				install(stage) {
					goodSettled.push(good.settled);
					bad.install(stage);
				},
			},
		]);
		expect(goodSettled).toEqual([false, true]);
		expect(good.failure).toBeUndefined();
	});

	it("applies a replacement by itself, and keeps it live when only the refreshed prompt fails", async () => {
		const refusal = new Error("render failed");
		const { apply, entry, attempts, enabled } = harness(() => undefined, refusal);
		const again = entry("first");
		const replacing: RecordedEntry = {
			...again,
			install(stage) {
				stage.present(stage.enabled, stage.mounted);
				stage.refreshHead();
			},
		};
		const [first, second, third] = [entry("first"), entry("second"), entry("third")];
		await apply([first, second, replacing, third]);

		expect(attempts).toEqual([
			["first", "second"],
			["first", "second"],
			["first", "second", "third"],
		]);
		expect(replacing.failure?.error).toBe(refusal);
		expect([first, second, third].map(item => item.failure)).toEqual([undefined, undefined, undefined]);
		expect(enabled()).toEqual(["first", "second", "third"]);
	});

	it("undoes a registration that throws part way and keeps the others", async () => {
		const { apply, entry, registry, enabled } = harness(() => undefined);
		const thrown = new Error("cannot install");
		const broken: RecordedEntry = {
			...entry("broken"),
			install(stage) {
				registry.add("broken");
				stage.onUndo(() => registry.delete("broken"));
				stage.present([...stage.enabled, "broken"], stage.mounted);
				throw thrown;
			},
		};
		await apply([entry("a"), broken, entry("b")]);

		expect(broken.failure?.error).toBe(thrown);
		expect(enabled()).toEqual(["a", "b"]);
		expect([...registry]).toEqual(["a", "b"]);
	});
});
