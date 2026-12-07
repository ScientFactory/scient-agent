import { expect, it } from "bun:test";
import { MCPTool } from "../../src/mcp/tool-bridge";
import type { MCPServerConnection, MCPToolDefinition } from "../../src/mcp/types";

it("leaves out MCP tools an app keeps for its own UI", () => {
	const tool = (name: string, visibility?: string[]): MCPToolDefinition => ({
		name,
		inputSchema: { type: "object" },
		...(visibility && { _meta: { ui: { visibility } } }),
	});
	const tools = MCPTool.fromTools({ name: "scanner" } as MCPServerConnection, [
		tool("plain"),
		tool("shared", ["model", "app"]),
		tool("app_only", ["app"]),
	]);
	expect(tools.map(t => t.mcpToolName)).toEqual(["plain", "shared"]);
});
