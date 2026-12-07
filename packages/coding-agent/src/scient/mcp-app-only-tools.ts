/** False for an MCP tool whose `_meta.ui.visibility` leaves out "model": an MCP App keeps it for its own UI. */
export function isModelVisibleMcpTool(tool: { _meta?: unknown } | undefined): boolean {
	const ui = (tool?._meta as { ui?: unknown } | undefined)?.ui;
	const visibility = (ui as { visibility?: unknown } | undefined)?.visibility;
	return !Array.isArray(visibility) || visibility.includes("model");
}
