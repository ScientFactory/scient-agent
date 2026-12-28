import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SourceMeta } from "@oh-my-pi/pi-coding-agent/capability/types";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { mcpOAuthCredentialId } from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import { MCP_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/mcp/protocol";
import type { JsonRpcRequest, MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { McpSignInPickup } from "@oh-my-pi/pi-coding-agent/scient/mcp-sign-in-pickup";
import { applyHostToolChangesAtOnce } from "@oh-my-pi/pi-coding-agent/scient/prompt-cache";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgApplyToolChangesImmediately } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A provider that does not carry tool changes after the cached prefix, so a warm cache holds them. */
const MODEL = mockModel("mock");
/** A second model of the same kind, for a round trip away from the warm one. */
const SECOND_MODEL = mockModel("mock-2");

function mockModel(id: string) {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	});
}

const READ: AgentTool = {
	name: "read",
	label: "read",
	description: "read tool",
	parameters: type({ path: "string" }),
	async execute() {
		return { content: [{ type: "text", text: "read" }] };
	},
};

/** A tool of an MCP server the host signed in to after the conversation started. */
const ADDED_MCP_TOOL = {
	name: "mcp__library_search",
	label: "library/search",
	description: "Search the library",
	parameters: type({ q: "string" }),
	mcpServerName: "library",
	mcpToolName: "search",
	async execute() {
		return { content: [{ type: "text", text: "found" }] };
	},
} as CustomTool;

const sessions: AgentSession[] = [];

afterEach(async () => {
	hostDefault(false);
	for (const session of sessions.splice(0)) await session.dispose();
});

/** Whether this process serves an RPC host, as `main` sets it at startup. */
function hostDefault(rpcHost: boolean): void {
	applyHostToolChangesAtOnce(rpcHost);
}

/** A model whose API carries tool changes after the cached prefix (Anthropic tool controls). */
const CARRYING_BASE = mockModel("mock-carrying");
const CARRYING_MODEL: typeof MODEL = {
	...CARRYING_BASE,
	// The flag is Anthropic's compat field; `carriesToolChanges` reads it on any model.
	compat: { ...CARRYING_BASE.compat, supportsMidConversationToolChanges: true } as typeof CARRYING_BASE.compat,
};
const SECOND_CARRYING_MODEL: typeof MODEL = { ...CARRYING_MODEL, id: "mock-carrying-2", name: "mock-carrying-2" };
const MODELS = [MODEL, SECOND_MODEL, CARRYING_MODEL, SECOND_CARRYING_MODEL];

interface OpenedSession {
	session: AgentSession;
	/** Wire tool names of each request. */
	wireTools: string[][];
	/** Each tool's wire parameters, by name, of each request. */
	wireSchemas: Record<string, string>[];
	/** The system prompt of each request. */
	systemPrompts: string[][];
	/** The tool names of each system prompt render. */
	renders: string[][];
	/** The session's tool registry, where an extension's late tools land (sdk.ts). */
	registry: Map<string, AgentTool>;
}

/**
 * A session on `model` (default {@link MODEL}) whose replies write the prompt cache of the model they
 * were sent to. With `sessionManager` it continues that saved conversation.
 */
function openSession(
	settings: Settings,
	options: { model?: typeof MODEL; sessionManager?: SessionManager } = {},
): OpenedSession {
	const wireTools: string[][] = [];
	const wireSchemas: Record<string, string>[] = [];
	const systemPrompts: string[][] = [];
	const renders: string[][] = [];
	const registry = new Map<string, AgentTool>([[READ.name, READ]]);
	const mocks = new Map(
		MODELS.map(model => [
			model.id,
			createMockModel({
				id: model.id,
				provider: model.provider,
				responses: Array.from({ length: 8 }, () => ({ content: ["ok"], usage: { input: 10, cacheWrite: 100 } })),
			}),
		]),
	);
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: options.model ?? MODEL,
			systemPrompt: ["initial"],
			tools: [READ],
			// A reopened session restores its transcript before the session is built (sdk.ts).
			messages: options.sessionManager?.buildSessionContext().messages ?? [],
		},
		convertToLlm,
		streamFn: async (model, context, streamOptions) => {
			systemPrompts.push([...(context.systemPrompt ?? [])]);
			wireTools.push((context.tools ?? []).map(tool => tool.name));
			wireSchemas.push(
				Object.fromEntries((context.tools ?? []).map(tool => [tool.name, JSON.stringify(tool.parameters)])),
			);
			return mocks.get(model.id)!.stream(model, context, streamOptions);
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(),
		settings,
		modelRegistry: {
			getApiKey: async () => "test-key",
			find: (provider: string, id: string) => MODELS.find(model => model.provider === provider && model.id === id),
			isUsingOAuth: () => false,
			hasConfiguredAuth: () => true,
			refreshSelectedModelMetadata: async (model: typeof MODEL) => model,
			clearSuppressedSelector: () => {},
		} as never,
		toolRegistry: registry,
		builtInToolNames: ["read"],
		rebuildSystemPrompt: async toolNames => {
			renders.push([...toolNames]);
			return { systemPrompt: [`tools:${toolNames.join(",")}`] };
		},
	});
	sessions.push(session);
	return { session, wireTools, wireSchemas, systemPrompts, renders, registry };
}

/** A session whose first reply wrote the prompt cache, with `mcpTools` connected before it. */
async function warmSession(
	settings: Settings,
	mcpTools: CustomTool[] = [],
	model: typeof MODEL = MODEL,
): Promise<OpenedSession> {
	const opened = openSession(settings, { model });
	await opened.session.setActiveToolPresentation(["read"], []);
	if (mcpTools.length > 0) await opened.session.refreshMCPTools(mcpTools);
	await opened.session.prompt("first");
	return opened;
}

describe("tool changes in a process serving an RPC host", () => {
	it("renders the prompt once for a burst of late tools, and declares them all on the next request", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const { session, wireTools, renders, registry } = await warmSession(settings);
		const rendersBefore = renders.length;
		// As sdk.ts adds an extension's late tools: each builds on the ones staged before it.
		const names = Array.from({ length: 50 }, (_, index) => `late_${index}`);
		await Promise.all(
			names.map(name =>
				session.runLateToolRegistration(
					stage => {
						registry.set(name, { ...READ, name, label: name });
						stage.present([...stage.enabled, name], stage.mounted);
					},
					{ name, signal: AbortSignal.timeout(30_000) },
				),
			),
		);
		expect(renders.length - rendersBefore).toBe(1);
		// Presentation sorts tools other than built-ins by name.
		const presented = ["read", ...names.toSorted()];
		expect(renders.at(-1)).toEqual(presented);
		await session.prompt("second");
		expect(wireTools.at(-1)).toEqual(presented);
		expect(renders.length - rendersBefore).toBe(1);
	});

	it("declares an MCP server's tools on the next request, with the prompt cache still warm", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const { session, wireTools } = await warmSession(settings);

		await session.refreshMCPTools([ADDED_MCP_TOOL]);
		await session.prompt("search the library");

		expect(wireTools[0]).toEqual(["read"]);
		expect(wireTools[1]).toContain(ADDED_MCP_TOOL.name);
		expect(session.headChangeHeld).toBe(false);
	});

	it("leaves the terminal default, which holds the tools until the next context refresh", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(false);
		const { session, wireTools } = await warmSession(settings);

		await session.refreshMCPTools([ADDED_MCP_TOOL]);
		await session.prompt("search the library");

		expect(wireTools[1]).toEqual(["read"]);
		expect(session.headChangeHeld).toBe(true);
	});

	it("keeps a configured value", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false, "context.applyToolChangesImmediately": false });
		hostDefault(true);
		const { session, wireTools } = await warmSession(settings);

		await session.refreshMCPTools([ADDED_MCP_TOOL]);
		await session.prompt("search the library");

		expect(wireTools[1]).toEqual(["read"]);
		expect(session.headChangeHeld).toBe(true);
	});

	it("lets a value configured after startup win over the host's default", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const { session, wireTools } = await warmSession(settings);
		cfgApplyToolChangesImmediately.set(settings, false);

		await session.refreshMCPTools([ADDED_MCP_TOOL]);
		await session.prompt("search the library");

		expect(cfgApplyToolChangesImmediately.get(settings)).toBe(false);
		expect(wireTools[1]).toEqual(["read"]);
		expect(session.headChangeHeld).toBe(true);
	});

	it("declares a tool connected on another model when the conversation returns to its warm model", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const { session, wireTools } = await warmSession(settings);

		session.agent.setModel(SECOND_MODEL);
		await session.refreshMCPTools([ADDED_MCP_TOOL]);
		session.agent.setModel(MODEL);
		await session.prompt("search the library");

		expect(wireTools[0]).toEqual(["read"]);
		expect(wireTools[1]).toContain(ADDED_MCP_TOOL.name);
		expect(session.headChangeHeld).toBe(false);
	});

	it("redeclares a connected tool whose parameters changed", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const { session, wireSchemas } = await warmSession(settings, [ADDED_MCP_TOOL]);
		expect(wireSchemas[0]?.[ADDED_MCP_TOOL.name]).not.toContain("limit");

		const reshaped = { ...ADDED_MCP_TOOL, parameters: type({ q: "string", limit: "number" }) } as CustomTool;
		await session.refreshMCPTools([reshaped]);
		await session.prompt("search the library");

		expect(wireSchemas[1]?.[ADDED_MCP_TOOL.name]).toContain("limit");
	});

	it("declares a tool connected after a saved conversation reopened, when it returns to its first model", async () => {
		using temp = TempDir.createSync("scient-rpc-reopen-");
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const first = openSession(settings, { sessionManager: SessionManager.create(temp.path(), temp.path()) });
		await first.session.setActiveToolPresentation(["read"], []);
		await first.session.prompt("on the first model");
		await first.session.setModel(SECOND_MODEL);
		await first.session.prompt("on the second model");
		const saved = first.session.sessionManager;
		await saved.flush();
		const file = saved.getSessionFile()!;
		await first.session.dispose();

		// Reopened on the second model: each model's head comes back from the saved conversation.
		const reopened = openSession(settings, {
			model: SECOND_MODEL,
			sessionManager: await SessionManager.open(file, temp.path()),
		});
		await reopened.session.setActiveToolPresentation(["read"], []);
		await reopened.session.refreshMCPTools([ADDED_MCP_TOOL]);
		await reopened.session.prompt("search on the second model");
		await reopened.session.setModel(MODEL);
		await reopened.session.prompt("search on the first model");

		expect(reopened.wireTools[0]).toContain(ADDED_MCP_TOOL.name);
		expect(reopened.wireTools[1]).toContain(ADDED_MCP_TOOL.name);
		expect(reopened.session.headChangeHeld).toBe(false);
	});

	it("carries a redefined MCP schema over RPC without rebuilding the warm prompt", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const model = {
			...CARRYING_MODEL,
			baseUrl: "",
			compat: { ...CARRYING_MODEL.compat, toolRedefinition: "any" },
		} as typeof MODEL;
		const { session, wireSchemas, renders } = await warmSession(settings, [ADDED_MCP_TOOL], model);
		const before = renders.length;
		const reshaped = { ...ADDED_MCP_TOOL, parameters: type({ q: "string", limit: "number" }) } as CustomTool;
		await session.refreshMCPTools([reshaped]);
		await session.prompt("search the library");
		expect(wireSchemas[1]?.[ADDED_MCP_TOOL.name]).toContain("limit");
		expect(renders).toHaveLength(before);
	});

	it("redeclares a reshaped tool on a model that carries tool changes after the cached prefix", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const { session, wireSchemas } = await warmSession(settings, [ADDED_MCP_TOOL], CARRYING_MODEL);
		expect(wireSchemas[0]?.[ADDED_MCP_TOOL.name]).not.toContain("limit");

		const reshaped = { ...ADDED_MCP_TOOL, parameters: type({ q: "string", limit: "number" }) } as CustomTool;
		await session.refreshMCPTools([reshaped]);
		await session.prompt("search the library");

		expect(wireSchemas[1]?.[ADDED_MCP_TOOL.name]).toContain("limit");
	});

	it.each([
		["carries", CARRYING_MODEL],
		["does not carry", MODEL],
	])(
		"declares the new schema of a tool that disconnects and returns reshaped, on a model that %s tool changes",
		async (_, model) => {
			const settings = Settings.isolated({ "compaction.enabled": false });
			hostDefault(true);
			const { session, wireSchemas } = await warmSession(settings, [ADDED_MCP_TOOL], model);
			await session.refreshMCPTools([]);
			await session.prompt("without the server");
			expect(wireSchemas[1]?.[ADDED_MCP_TOOL.name]).toBeUndefined();

			const reshaped = { ...ADDED_MCP_TOOL, parameters: type({ q: "string", limit: "number" }) } as CustomTool;
			await session.refreshMCPTools([reshaped]);
			await session.prompt("search the library");
			await session.prompt("search again");

			expect(wireSchemas[2]?.[ADDED_MCP_TOOL.name]).toContain("limit");
			expect(wireSchemas[3]?.[ADDED_MCP_TOOL.name]).toContain("limit");
		},
	);

	it("carries a tool that disconnects and returns unchanged without declaring the tools again", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		hostDefault(true);
		const { session, wireSchemas } = await warmSession(settings, [ADDED_MCP_TOOL], CARRYING_MODEL);
		const agent = session.agent;
		const commitWireTools = agent.commitWireTools.bind(agent);
		let fullDeclarations = 0;
		agent.commitWireTools = () => {
			fullDeclarations += 1;
			return commitWireTools();
		};
		await session.refreshMCPTools([]);
		await session.prompt("without the server");
		await session.refreshMCPTools([ADDED_MCP_TOOL]);
		await session.prompt("search the library");

		expect(wireSchemas[2]?.[ADDED_MCP_TOOL.name]).toEqual(wireSchemas[0]?.[ADDED_MCP_TOOL.name]);
		expect(fullDeclarations).toBe(0);
	});

	describe.each([
		["in memory", false],
		["reopened", true],
	])("a tool that returns while the conversation switches back to a warm model (%s)", (_, reopen) => {
		const LIMITED = { ...ADDED_MCP_TOOL, parameters: type({ q: "string", limit: "number" }) } as CustomTool;

		/**
		 * The first model declared LIMITED, the second the plain tool, and each withdrew it. Returns the
		 * session on the second model with the first model's declaring request.
		 */
		async function declaredOnEach(settings: Settings, dir: string) {
			const first = openSession(settings, {
				model: CARRYING_MODEL,
				sessionManager: SessionManager.create(dir, dir),
			});
			let opened = first;
			await opened.session.setActiveToolPresentation(["read"], []);
			await opened.session.prompt("first");
			await opened.session.refreshMCPTools([LIMITED]);
			await opened.session.prompt("search with a limit");
			await opened.session.refreshMCPTools([]);
			await opened.session.prompt("without the server");
			await opened.session.setModel(SECOND_CARRYING_MODEL);
			await opened.session.refreshMCPTools([ADDED_MCP_TOOL]);
			await opened.session.prompt("search on the second model");
			await opened.session.refreshMCPTools([]);
			await opened.session.prompt("without the server again");
			if (reopen) {
				const saved = opened.session.sessionManager;
				await saved.flush();
				const file = saved.getSessionFile()!;
				await opened.session.dispose();
				opened = openSession(settings, {
					model: SECOND_CARRYING_MODEL,
					sessionManager: await SessionManager.open(file, dir),
				});
				await opened.session.setActiveToolPresentation(["read"], []);
				await opened.session.prompt("resumed");
			}
			return {
				opened,
				firstPrompt: first.systemPrompts[1],
				firstSchema: first.wireSchemas[1]?.[ADDED_MCP_TOOL.name],
			};
		}

		it.each([
			["during the switch", true],
			["after the switch", false],
		])("keeps the returning model's warm head when the tool reconnects %s", async (_, duringSwitch) => {
			using temp = TempDir.createSync("scient-rpc-switch-");
			const settings = Settings.isolated({ "compaction.enabled": false });
			hostDefault(true);
			const { opened, firstPrompt, firstSchema } = await declaredOnEach(settings, temp.path());
			const { session, wireSchemas, systemPrompts } = opened;
			const agent = session.agent;
			const commitWireTools = agent.commitWireTools.bind(agent);
			let fullDeclarations = 0;
			agent.commitWireTools = () => {
				fullDeclarations += 1;
				return commitWireTools();
			};
			let reconnect: Promise<void> | undefined;
			const off = session.subscribe(event => {
				if (event.type === "model_changed" && duringSwitch) reconnect = session.refreshMCPTools([LIMITED]);
			});
			await session.setModel(CARRYING_MODEL);
			off();
			expect(reconnect !== undefined).toBe(duringSwitch);
			await (reconnect ?? session.refreshMCPTools([LIMITED]));
			await session.prompt("back on the first model");
			await session.prompt("again");

			expect(wireSchemas.at(-1)?.[ADDED_MCP_TOOL.name]).toEqual(firstSchema);
			expect(systemPrompts.at(-1)).toEqual(firstPrompt);
			expect(fullDeclarations).toBe(0);
		});

		it("declares the new schema when the tool returns reshaped for the returning model during the switch", async () => {
			using temp = TempDir.createSync("scient-rpc-switch-");
			const settings = Settings.isolated({ "compaction.enabled": false });
			hostDefault(true);
			const { opened } = await declaredOnEach(settings, temp.path());
			const { session, wireSchemas } = opened;
			const wider = {
				...ADDED_MCP_TOOL,
				parameters: type({ q: "string", limit: "number", page: "number" }),
			} as CustomTool;
			let reconnect: Promise<void> | undefined;
			const off = session.subscribe(event => {
				if (event.type === "model_changed") reconnect = session.refreshMCPTools([wider]);
			});
			await session.setModel(CARRYING_MODEL);
			off();
			await reconnect;
			await session.prompt("back on the first model");
			await session.prompt("again");

			expect(wireSchemas.at(-2)?.[ADDED_MCP_TOOL.name]).toContain("page");
			expect(wireSchemas.at(-1)?.[ADDED_MCP_TOOL.name]).toContain("page");
		});
	});

	it("declares the tools of a server the host signed in to from another process on the next prompt", async () => {
		using temp = TempDir.createSync("scient-rpc-sign-in-");
		const db = path.join(temp.path(), "auth.db");
		// The session's sign-in store, and the host's sign-in process writing to the same one.
		const sessionAuth = new AuthStorage(new SqliteAuthCredentialStore(new Database(db)));
		const hostAuth = new AuthStorage(new SqliteAuthCredentialStore(new Database(db)));
		const http = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const { id, method } = (await request.json()) as JsonRpcRequest;
				const result = { resultType: "complete", ttlMs: 60_000, cacheScope: "public" };
				if (method === "server/discover") {
					const capabilities = { tools: {} };
					return Response.json({
						jsonrpc: "2.0",
						id,
						result: { ...result, supportedVersions: [MCP_PROTOCOL_VERSION], capabilities },
					});
				}
				if (request.headers.get("authorization") !== "Bearer signed-in") {
					return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
				}
				const tools = [{ name: "search", inputSchema: { type: "object" } }];
				return Response.json({ jsonrpc: "2.0", id, result: { ...result, tools } });
			},
		});
		const url = http.url.href;
		const configs: Record<string, MCPServerConfig> = { library: { type: "http", url } };
		const manager = new MCPManager(temp.path());
		manager.setAuthStorage(sessionAuth);
		try {
			const settings = Settings.isolated({ "compaction.enabled": false });
			hostDefault(true);
			const source = { provider: "mcp-json", providerName: "MCP", level: "user", path: db } as SourceMeta;
			await manager.connectServers(configs, { library: source });
			expect(manager.getTools()).toEqual([]);
			const { session, wireTools } = await warmSession(settings);
			const pickup = new McpSignInPickup(manager, sessionAuth, () => session.refreshMCPTools(manager.getTools()));
			pickup.seed();

			await hostAuth.credentials.set(mcpOAuthCredentialId(url), {
				type: "oauth",
				access: "signed-in",
				refresh: "r",
				expires: Date.now() + 3_600_000,
			});
			// RPC mode runs the pickup before each prompt, with its production budget.
			await pickup.beforePrompt();
			await session.prompt("search the library");

			expect(wireTools[0]).toEqual(["read"]);
			expect(wireTools[1]?.some(name => name.includes("search"))).toBe(true);
		} finally {
			await manager.disconnectAll();
			http.stop(true);
			hostAuth.close();
			sessionAuth.close();
		}
	});
});
