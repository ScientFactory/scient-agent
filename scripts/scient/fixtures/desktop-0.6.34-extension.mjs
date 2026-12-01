// The extension API calls Scient Desktop v0.6.34 makes from the extension it generates for each
// conversation (apps/server/src/provider/omp/OmpScientExtension.ts at that tag), with fixed tools
// in place of its MCP proxy. Frozen: shipped Desktops keep making exactly these calls.

const awareness =
	"DESKTOP_AWARENESS_SENTINEL" +
	"\nFind optional Scient and connector tools in the session's command catalog. If a service has a link, read it for the exact commands. In bash, run <command> --help for usage, then <command> <args> or <command> -j '<json>'. Call top-level tools directly.";

const result = text => ({
	content: [{ type: "text", text }],
	details: { content: [{ type: "text", text }], isError: false },
});

const tools = [
	// A core Scient tool: always top-level.
	{
		name: "scient_fixture_echo",
		loadMode: "essential",
		serverName: "Scient",
		serverDescription: "Scient workspace tools",
		description: "Echo the text back.",
		parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
		run: args => `${args.text}:essential`,
	},
	// A connector tool: `discoverable` whenever the connector load mode is `commands`.
	{
		name: "wirefixture_lookup",
		loadMode: "discoverable",
		serverName: "wirefixture",
		serverDescription: "Wire Fixture, a Scient connector",
		description: "Look up a record.",
		parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		run: args => `LOOKUP_${args.query}`,
	},
];

export default async function scientOmpExtension(pi) {
	for (const tool of tools) {
		pi.registerTool({
			name: tool.name,
			label: tool.name,
			loadMode: tool.loadMode,
			mcpServerName: tool.serverName,
			mcpServerDescription: tool.serverDescription,
			mcpToolName: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			strict: false,
			async execute(_id, args) {
				return result(tool.run(args));
			},
		});
	}
	const toolNames = tools.map(tool => tool.name);
	pi.on("tool_result", event => {
		if (toolNames.includes(event.toolName) && event.details?.isError === true) return { isError: true };
		return undefined;
	});
	pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, awareness] }));
	pi.registerCommand("scient-status", {
		description: "Show the Scient connection for this Scient Agent session",
		async handler(_args, ctx) {
			ctx.ui.notify("Scient connected: 1 tools. Full access; no native sandbox.", "info");
		},
	});
}
