import type { Settings } from "../config/settings";
import { cfgToolsCommandDocs, cfgToolsCommandInline } from "../tools/settings";
import { truncateHeadBytes } from "../tools/streaming-output";
import {
	listUngroupedToolCommands,
	planToolCommandPromptDocs,
	type ToolCommandPromptDocs,
	type ToolCommandState,
} from "../tools/tool-commands";
import { prompt } from "@oh-my-pi/pi-utils";
import catalogTemplate from "./command-catalog.md" with { type: "text" };
import serviceRow from "./command-service-row.md" with { type: "text" };

interface ServiceTool {
	readonly name: string;
	readonly description?: string;
	readonly summary?: string;
	readonly mcpServerName?: unknown;
	/** Stable service identity set by the registering extension, such as a ChatGPT app id; tool proxies carry it through. */
	readonly mcpServerId?: unknown;
	/** One line about the service, set by the registering extension; tool proxies carry it through. */
	readonly mcpServerDescription?: unknown;
	readonly mcpToolName?: unknown;
}

/** A service row lists its tool names, as Claude Code does, while they fit; larger ones point to their listing. */
const SERVICE_NAMES_ROW_BYTES = 4_000;
const SERVICE_NAMES_TOTAL_BYTES = 8_000;

/**
 * Every MCP server is one row. Its key is the id its extension sets, else the case-folded server
 * name (all a shipped Desktop sends, and the agent's own MCP server names); display names and
 * exact execution paths remain intact.
 */
function serviceKey(tool: ServiceTool): string | undefined {
	if (typeof tool.mcpServerName !== "string" || !tool.mcpServerName.trim()) return undefined;
	if (typeof tool.mcpServerId === "string" && tool.mcpServerId.trim()) return tool.mcpServerId.trim();
	return tool.mcpServerName.trim().toLowerCase();
}

function oneLine(text: string): string {
	return truncateHeadBytes(text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim(), 200).text;
}

function serviceDescription(tools: readonly ServiceTool[]): string | undefined {
	const description = tools[0]!.mcpServerDescription;
	return typeof description === "string" ? oneLine(description).replace(/[.\s]+$/, "") || undefined : undefined;
}

function toolCount(count: number): string {
	return `${count} ${count === 1 ? "tool" : "tools"}`;
}

function servicePath(key: string): string {
	return `services/${encodeURIComponent(key)}`;
}

/** Inline entries keep their help and remote routes. Only catalog entries may share a row. */
function* groupedServiceTools(
	state: ToolCommandState | undefined,
	getDocs: () => ToolCommandPromptDocs | undefined,
	only?: ReadonlySet<string>,
) {
	if (!state?.mountedNames.size) return;
	let plannedDocs: ToolCommandPromptDocs | undefined;
	for (const name of state.mountedNames) {
		if (only && !only.has(name)) continue;
		const tool = state.tools.get(name);
		const key = tool && serviceKey(tool);
		if (!tool || !key) continue;
		if (!plannedDocs) {
			if (!state.isActive("read")) return;
			plannedDocs = getDocs();
			if (!plannedDocs) return;
		}
		if (plannedDocs.catalog.has(name)) yield { key, tool };
	}
}

/** Rows list their names smallest first while the total lasts, so a large server mounted first never starves the rest. */
function listedNames(groups: ReadonlyMap<string, readonly ServiceTool[]>): Map<string, string> {
	const rows = [...groups].map(([key, tools]) => {
		const names = tools.map(tool => tool.name).join(", ");
		return { key, names, bytes: Buffer.byteLength(names, "utf-8") };
	});
	const listed = new Map<string, string>();
	let budget = SERVICE_NAMES_TOTAL_BYTES;
	for (const row of rows.sort((a, b) => a.bytes - b.bytes)) {
		if (row.bytes > SERVICE_NAMES_ROW_BYTES || row.bytes > budget) continue;
		listed.set(row.key, row.names);
		budget -= row.bytes;
	}
	return listed;
}

/** One row per service; `only` limits it to some mounted names, as a mount notice does. */
export function projectCommandServices(
	state: ToolCommandState | undefined,
	getDocs: () => ToolCommandPromptDocs | undefined,
	only?: ReadonlySet<string>,
) {
	const names = new Set<string>();
	const groups = new Map<string, ServiceTool[]>();
	for (const { key, tool } of groupedServiceTools(state, getDocs, only)) {
		const group = groups.get(key) ?? [];
		group.push(tool);
		groups.set(key, group);
		names.add(tool.name);
	}
	const listed = listedNames(groups);
	const rows: string[] = [];
	for (const [key, tools] of groups) {
		rows.push(
			prompt
				.render(serviceRow, {
					service: oneLine(String(tools[0]!.mcpServerName)),
					description: serviceDescription(tools),
					count: toolCount(tools.length),
					names: listed.get(key),
					path: servicePath(key),
				})
				.trim(),
		);
	}
	const section = rows.length
		? ["## Service commands", "", ...rows, "", "Run `<command> --help` in bash before first use."].join("\n")
		: "";
	return {
		names,
		section,
		remaining: <T extends ServiceTool>(tools: T[]) => tools.filter(tool => !names.has(tool.name)),
	};
}

/** A mount notice carries its services' rows inside its wrapper. */
function withServiceRows(notice: string, section: string): string {
	const end = notice.lastIndexOf("</system-notice>");
	return section && end >= 0 ? `${notice.slice(0, end)}\n${section}\n${notice.slice(end)}` : notice;
}

/** A service row covers its grouped commands and their wire aliases in the eval description. */
export function evalPromptToolNames(
	names: string[],
	state: ToolCommandState | undefined,
	getDocs: () => ToolCommandPromptDocs | undefined,
): string[] {
	if (!state?.mountedNames.size) return names;
	const hidden = new Set<string>();
	for (const { tool } of groupedServiceTools(state, getDocs)) {
		hidden.add(tool.name);
		const alias = tool.customWireName;
		// An exact registry name wins over another tool's wire spelling. Ambiguous aliases
		// already have no entry in the eval bridge's callable-name snapshot.
		if (alias && !state.tools.has(alias)) hidden.add(alias);
	}
	return names.filter(name => !hidden.has(name));
}

/**
 * The command surface's service rows under the session's command-docs settings, in each form Oh My Pi's
 * session tools use: the eval description, the route projection, the summary-listed names and a mount
 * notice, for which `only` names the mounted commands. The docs plan and the service projection are worked
 * out once, when first needed; each read of `routes` lists the remaining commands again.
 */
export function commandServices(state: ToolCommandState | undefined, settings: Settings, only?: ReadonlySet<string>) {
	let docs: ToolCommandPromptDocs | undefined;
	const getDocs = () =>
		(docs ??=
			state &&
			planToolCommandPromptDocs(state, cfgToolsCommandDocs.get(settings), cfgToolsCommandInline.get(settings)));
	let projection: ReturnType<typeof projectCommandServices> | undefined;
	const services = () => (projection ??= projectCommandServices(state, getDocs, only));
	const routes = () => services().remaining(state ? listUngroupedToolCommands(state) : []);
	return {
		/** Names the service rows list. */
		get names(): ReadonlySet<string> {
			return services().names;
		},
		/** The rows, as a prompt section; empty without services. */
		get section(): string {
			return services().section;
		},
		/** Mounted commands no service row lists, for Oh My Pi's route projection. */
		get routes() {
			return routes();
		},
		/** `tools` without the ones a service row lists. */
		remaining: <T extends ServiceTool>(tools: T[]) => services().remaining(tools),
		/** The eval description's tool names without those a service row covers. */
		evalToolNames: (names: string[]) => evalPromptToolNames(names, state, getDocs),
		/** Names the rows list, and the routed commands `project` lists that the catalog summarises. */
		summaryListedNames: (project: (tools: ReturnType<typeof routes>) => { mappings: readonly { name: string }[] }) =>
			new Set([
				...services().names,
				...project(routes())
					.mappings.filter(mapping => getDocs()?.catalog.has(mapping.name))
					.map(mapping => mapping.name),
			]),
		/** A mount notice with the rows inside its wrapper. */
		notice: (text: string) => withServiceRows(text, services().section),
	};
}

/** Read the live roster so unmounts and command aliases take effect on the next read. */
export function serviceCommandDocs(state: ToolCommandState | undefined, topic: string): string {
	let key: string;
	try {
		key = decodeURIComponent(topic);
	} catch {
		throw new Error("Invalid service catalog URL.");
	}
	const tools: ServiceTool[] = [];
	if (state) {
		for (const name of state.mountedNames) {
			const tool = state.tools.get(name);
			if (tool && serviceKey(tool) === key) tools.push(tool);
		}
	}
	if (!tools.length) throw new Error("No mounted tools for this service. Check the session's command catalog.");
	return prompt.render(catalogTemplate, {
		service: oneLine(String(tools[0]!.mcpServerName)),
		description: serviceDescription(tools),
		tools: tools.map(tool => ({
			remote: JSON.stringify(typeof tool.mcpToolName === "string" ? tool.mcpToolName : tool.name)
				.replaceAll("`", "\\u0060")
				.replaceAll("\u2028", "\\u2028")
				.replaceAll("\u2029", "\\u2029"),
			name: tool.name,
			summary: oneLine(tool.summary || tool.description || tool.name),
		})),
	});
}
