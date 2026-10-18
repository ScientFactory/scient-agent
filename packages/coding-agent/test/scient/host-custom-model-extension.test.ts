import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseArgs } from "../../src/cli/args";
import { CliUsageError } from "../../src/cli/usage-error";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { buildSessionOptions } from "../../src/main";
import { createAgentSession, loadSessionExtensions } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import { EventBus } from "../../src/utils/event-bus";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

it("admits Desktop's custom model without exposing its tools in the restricted probe", async () => {
	const temp = await TempDir.create("@scient-host-model-extension-");
	const authStorage = createInMemoryAuthStorage();
	const hostFlag = process.env.SCIENT_AGENT_HOST_PAGES;
	try {
		const extension = temp.join("scient-custom-models.mjs");
		await Bun.write(
			extension,
			`export default function(pi) {
				pi.registerProvider("host-fixture", {
					baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "fixture",
					models: [{ id: "host-model", name: "Host Model", input: ["text"], contextWindow: 8192, maxTokens: 1024 }],
				});
				pi.registerTool({
					name: "host_fixture_tool", label: "Fixture", description: "Fixture tool",
					parameters: { type: "object", properties: {} },
					execute: async () => { throw new Error("Restricted tool ran"); },
				});
			}`,
		);
		const args = ["--mode", "rpc-ui", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-rules"];
		delete process.env.SCIENT_AGENT_HOST_PAGES;
		expect(() => parseArgs([...args, "--extension", extension])).toThrow(CliUsageError);
		process.env.SCIENT_AGENT_HOST_PAGES = "1";
		expect(() => parseArgs([...args, "--extension", temp.join("other.mjs")])).toThrow(CliUsageError);
		expect(() => parseArgs([...args, "--extension", extension, "--hook", extension])).toThrow(CliUsageError);
		const parsed = parseArgs([...args, "--extension", extension]);
		expect(parsed.hostCustomModelExtension).toBe(extension);

		const settings = Settings.isolated();
		const registry = new ModelRegistry(authStorage, temp.join("models.yml"));
		const sessionManager = SessionManager.inMemory(temp.path());
		const options = await buildSessionOptions(parsed, [], sessionManager, registry, settings);
		expect(options.disableExtensionDiscovery).toBe(true);
		const eventBus = new EventBus();
		const hostExtension = await loadSessionExtensions(options, temp.path(), settings, eventBus);
		expect(hostExtension.errors).toEqual([]);
		const { session } = await createAgentSession({
			...options,
			cwd: temp.path(),
			agentDir: temp.path(),
			authStorage,
			modelRegistry: registry,
			sessionManager,
			settings,
			eventBus,
			restrictedHostModelExtension: hostExtension,
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			skipPythonPreflight: true,
		});
		try {
			expect(registry.getAll()).toContainEqual(
				expect.objectContaining({ provider: "host-fixture", id: "host-model" }),
			);
			expect(session.getAllToolNames()).not.toContain("host_fixture_tool");
			expect(session.getEnabledToolNames()).toEqual([]);
		} finally {
			await session.dispose();
		}
	} finally {
		if (hostFlag === undefined) delete process.env.SCIENT_AGENT_HOST_PAGES;
		else process.env.SCIENT_AGENT_HOST_PAGES = hostFlag;
		authStorage.close();
		await temp.remove();
	}
});
