import { expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type } from "@oh-my-pi/omptype";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { createAgentSession } from "../../src/sdk";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";

async function openServiceSession(temp: TempDir, settings: Settings) {
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("openai", "test-key");
	const calls: string[] = [];
	const lastCommand = "service__record_702_e5b2bd51";
	const parameters = type({ query: "string" });
	const lateCommands = ["mcp__late_build", "mcp__late_test", "mcp__late_run"];
	const { session } = await createAgentSession({
		cwd: temp.path(),
		agentDir: temp.join("agent"),
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, temp.join("models.yml")),
		model: getBundledModel("openai", "gpt-4o-mini"),
		settings,
		sessionManager: SessionManager.inMemory(temp.path()),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		extensions: [
			pi => {
				for (let index = 0; index < 703; index++)
					pi.registerTool({
						name: index === 702 ? lastCommand : `service__record_${index}`,
						label: "service",
						loadMode: "discoverable",
						defaultInactive: index === 702,
						description: "Find a record in the connected service.",
						parameters,
						mcpServerName: "service",
						// Read through the tool proxy, like the ChatGPT apps and Scient's bridge set it.
						...{ mcpServerDescription: "Synthetic records." },
						mcpToolName: index === 702 ? "record.702" : `record_${index}`,
						async execute(_id, args) {
							calls.push(args.query);
							return { content: [{ type: "text", text: args.query }] };
						},
					});
				// A server the agent connects later, as its own MCP servers do: undescribed.
				for (const name of lateCommands)
					pi.registerTool({
						name,
						label: name,
						loadMode: "discoverable",
						defaultInactive: true,
						description: "A long per-tool summary the mount notice must not repeat for every command.",
						parameters,
						mcpServerName: "late",
						mcpToolName: name,
						async execute() {
							return { content: [] };
						},
					});
			},
		],
	});
	return { session, authStorage, calls, lastCommand, lateCommands };
}

it("exposes large services as one command and routes a late alias under the default namespace policy", async () => {
	using temp = TempDir.createSync("scient-namespace-session-");
	const { session, authStorage, calls, lastCommand } = await openServiceSession(temp, Settings.isolated());
	try {
		const initial = session.systemPrompt.join("\n");
		expect(initial).toContain("mcp-service");
		expect(initial).toContain("702 tools");
		expect(initial).not.toContain("service__record_0");
		expect(initial).not.toContain("help://services/service");
		await session.setActiveToolPresentation(
			[...session.getEnabledToolNames(), lastCommand],
			[...session.getMountedToolCommandNames(), lastCommand],
		);
		expect(session.systemPrompt.join("\n")).toContain("703 tools");
		expect(session.getToolForEvalBridge(lastCommand)?.name).toBe(lastCommand);
		const bash = session.getToolByName("bash")!;
		const help = await bash.execute("usage", { command: "mcp-service record_702 --help" });
		expect(JSON.stringify(help.content)).toContain("--query");
		expect(calls).toEqual([]);
		const result = await bash.execute("call", { command: "mcp-service record_702 --query lab" });
		expect(result.isError).not.toBe(true);
		expect(calls).toEqual(["lab"]);
	} finally {
		await session.dispose();
		authStorage.close();
	}
});

it("keeps external tool names out of the initial SDK prompt and eval description and mount notices", async () => {
	using temp = TempDir.createSync("scient-context-session-");
	const { session, authStorage, calls, lastCommand, lateCommands } = await openServiceSession(
		temp,
		Settings.isolated({ "mcp.namespaceThreshold": 0 }),
	);
	try {
		const prompt = session.systemPrompt.join("\n");
		expect(prompt.match(/help:\/\/services\/service/g)).toHaveLength(1);
		expect(prompt).toContain("702 tools");
		expect(prompt).not.toContain("service__record_0");
		expect(session.getToolByName("eval")?.description).not.toContain("service__record_0");
		expect(session.getToolForEvalBridge("service__record_0")?.name).toBe("service__record_0");
		const enabled = session.getEnabledToolNames();
		const mounted = session.getMountedToolCommandNames();
		// Late discovery before the first request must update the service count without a second listing.
		await session.setActiveToolPresentation([...enabled, lastCommand], [...mounted, lastCommand]);
		expect(session.systemPrompt.join("\n")).toContain("703 tools");
		const read = session.getToolByName("read")!;
		const first = await read.execute("first", { path: "help://services/service:1-12:raw" });
		expect(JSON.stringify(first.content)).toContain("service__record_0");
		expect(JSON.stringify(first.content)).not.toContain(lastCommand);
		const rest = await read.execute("tail", { path: "help://services/service:601-:raw" });
		expect(rest.content).toContainEqual(
			expect.objectContaining({ text: expect.stringContaining('"record.702" → `' + lastCommand + "`") }),
		);
		const write = session.getToolByName("write")!;
		await expect(write.execute("read-only", { path: "help://services/service", content: "{}" })).rejects.toThrow(
			/read.only|writ/i,
		);
		const bash = session.getToolByName("bash")!;
		const help = await bash.execute("usage", { command: lastCommand + " --help" });
		expect(JSON.stringify(help.content)).toContain("--query");
		expect(calls).toEqual([]);
		const result = await bash.execute("call", { command: lastCommand + ` -j '{"query":"lab"}'` });
		expect(result.isError).not.toBe(true);
		expect(calls).toEqual(["lab"]);
		// A reply that wrote the prompt cache: a later mount is announced instead of refolding the prompt.
		session.agent.streamFn = createMockModel({
			id: "gpt-4o-mini",
			provider: "openai",
			handler: { content: ["ok"], usage: { input: 10, cacheWrite: 100 } },
		}).stream;
		await session.prompt("hello");
		const notices = session.agent.state.messages.filter(
			m => m.role === "custom" && m.customType === "tool-command-mount-notice",
		);
		expect(JSON.stringify(notices)).not.toContain(lastCommand);
		await session.setActiveToolPresentation(
			[...session.getEnabledToolNames(), ...lateCommands],
			[...session.getMountedToolCommandNames(), ...lateCommands],
		);
		await session.prompt("again");
		const late = session.agent.state.messages.filter(
			m => m.role === "custom" && m.customType === "tool-command-mount-notice",
		);
		// A server mounted after the first request arrives as one row, not a line per command.
		expect(late).toHaveLength(1);
		expect(JSON.stringify(late)).toContain("- late (3 tools): mcp__late_build, mcp__late_run, mcp__late_test.");
		expect(JSON.stringify(late)).not.toContain("per-tool summary");
		const all = session.getEnabledToolNames();
		const mounts = session.getMountedToolCommandNames();
		await session.setActiveToolPresentation(
			all.filter(name => name !== "read"),
			mounts,
		);
		await session.forceHeadFold();
		const noReader = session.systemPrompt.join("\n");
		expect(noReader).not.toContain("help://services/service");
		expect(noReader).toContain(lastCommand);
		expect(noReader).toContain("MCP Tool Commands");
		await session.setActiveToolPresentation(
			all.filter(name => name !== "bash"),
			mounts,
		);
		await session.forceHeadFold();
		expect(session.getActiveToolNames()).toContain(lastCommand);
		expect(session.getMountedToolCommandNames()).not.toContain(lastCommand);
		expect(session.systemPrompt.join("\n")).not.toContain("help://services/service");
		await expect(read.execute("stale", { path: "help://services/service" })).rejects.toThrow("No mounted tools");
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
