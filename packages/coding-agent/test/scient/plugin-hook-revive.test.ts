/** A subagent that was parked comes back with the plugin hooks it was spawned with. */
import { expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { PortableHooks } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/index";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { reloadSessionPluginHooks } from "@oh-my-pi/pi-coding-agent/scient/plugin-hooks";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("plugin-hook-revive-", "test/plugin-hook-revive", { headless: true });

const parents = {
	"its parent's guard, though the parent runs others since": () =>
		new PortableHooks([
			{
				name: "original",
				displayName: "original",
				root: "",
				data: "",
				handlers: { UserPromptSubmit: [{ command: "never-run", args: [] }] },
			},
		]),
	"none, when its parent ran none": () => null,
};

it.each(Object.entries(parents))(
	"a parked child is revived with %s",
	async (_name, parentHooks) => {
		const cwd = workspace.join("home", "work");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = createMockModel({
			handler: () => ({
				content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }],
			}),
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
		const hooks = parentHooks();
		const id = "Parked";
		const state = (session: ReturnType<typeof localSession>) => ({
			plugins: session.pluginHooks?.plugins.map(plugin => plugin.name) ?? null,
			judges: session.judgesSubmissions,
		});
		try {
			const result = await runSubprocess({
				outputSchema: {},
				cwd,
				artifactsDir: workspace.join("artifacts"),
				agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
				task: "report",
				index: 0,
				id,
				modelOverride: `mock/${model.id}`,
				authStorage,
				modelRegistry,
				settings: quietWorkerSettings({ modelRoles: { default: `mock/${model.id}` } }),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
				pluginHooks: hooks,
			});
			expect(result.exitCode, JSON.stringify(result)).toBe(0);
			const spawned = state(localSession(AgentRegistry.global().get(id)!.session!));
			expect(spawned).toEqual(hooks ? { plugins: ["original"], judges: true } : { plugins: null, judges: false });

			await AgentLifecycleManager.global().park(id);
			// The home holds no plugins: the parent runs none from here on.
			if (hooks) await reloadSessionPluginHooks(hooks, { cwd, discoveryDisabled: false });
			expect(hooks?.plugins ?? []).toEqual([]);
			expect(state(localSession(await AgentLifecycleManager.global().ensureLive(id)))).toEqual(spawned);
		} finally {
			authStorage.close();
		}
	},
	30_000,
);
