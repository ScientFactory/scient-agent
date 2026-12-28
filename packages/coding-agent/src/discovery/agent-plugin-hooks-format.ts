/**
 * Agent Plugins 1.1.0 portable hooks configuration (`hooks.json`, spec §7.3.1–§7.3.2).
 *
 * Pure validation: the closed outer document, each event member and each handler, with the
 * spec's failure boundaries — an invalid document disables only the hooks component, an invalid
 * event member or handler is skipped on its own. Handler commands are resolved against the
 * plugin root and contained within it; `args` get `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` expansion.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { agentPluginComponentSchemaError, type AgentPluginVersion } from "./agent-plugin-versions";
import { isContainedResolved } from "./contained-path";

/** The portable hook events, all of which a hooks-capable client implements (spec §11.1). */
export const PORTABLE_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const;

export type PortableHookEvent = (typeof PORTABLE_HOOK_EVENTS)[number];

/** One launch-ready handler: a fresh process per invocation, in the plugin root (spec §7.3.3). */
export interface PortableHookHandler {
	/** Absolute path for a plugin-relative command; a bare executable name otherwise (resolved at launch). */
	command: string;
	/** Arguments after placeholder expansion. */
	args: string[];
}

/** The hooks one enabled plugin contributes. */
export interface PortableHookPlugin {
	/** The portable plugin name (spec §5.5), qualified by the source when it can repeat (`name@marketplace`). */
	name: string;
	/** Name to show people: the manifest's `displayName` when usable, else {@link name}. */
	displayName: string;
	/** Filesystem-resolved plugin root: every handler's working directory and `PLUGIN_ROOT`. */
	root: string;
	/** Client-managed persistent data directory: `PLUGIN_DATA` (spec §9.1). */
	data: string;
	handlers: Partial<Record<PortableHookEvent, PortableHookHandler[]>>;
}

/**
 * Outcome of parsing `hooks.json`: `disabled` when the outer document is invalid (the hooks
 * component is off for this plugin, other components keep loading), else the valid handlers and
 * a warning for each skipped event member or handler.
 */
export type AgentPluginHooksResult =
	| { status: "disabled"; reason: string }
	| { status: "ok"; handlers: PortableHookPlugin["handlers"]; warnings: string[] };

export interface AgentPluginHooksOptions {
	/** Filesystem-resolved plugin root. */
	pluginRoot: string;
	/** Client-managed persistent data directory for this plugin. */
	pluginData: string;
	/** The version `plugin.json` targets; hooks.json must target the same one (spec §10.1). */
	specVersion: AgentPluginVersion;
}

const HANDLER_FIELDS: Record<string, true> = { command: true, args: true, extensions: true };

function isPortableHookEvent(name: string): name is PortableHookEvent {
	return (PORTABLE_HOOK_EVENTS as readonly string[]).includes(name);
}

/** Single, non-recursive replacement of the two plugin placeholders (spec §9.2). */
function expandPlaceholders(value: string, pluginRoot: string, pluginData: string): string {
	return value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/g, (_match, which: string) =>
		which === "ROOT" ? pluginRoot : pluginData,
	);
}

async function parseHandler(
	raw: unknown,
	{ pluginRoot, pluginData }: AgentPluginHooksOptions,
): Promise<{ handler: PortableHookHandler } | { error: string }> {
	if (!isRecord(raw)) return { error: "handler must be an object" };
	for (const key in raw) {
		if (!Object.hasOwn(HANDLER_FIELDS, key)) return { error: `unknown field "${key}"` };
	}
	const command = raw.command;
	if (typeof command !== "string" || command.length === 0) return { error: `"command" must be a non-empty string` };
	let resolved: string;
	if (command.startsWith("./")) {
		resolved = path.resolve(pluginRoot, command);
		if (!(await isContainedResolved(pluginRoot, resolved))) {
			return { error: `"command" resolves outside the plugin root` };
		}
	} else if (command.includes("/") || command.includes("\\")) {
		return { error: `"command" must be a bare executable name or a plugin-relative ./ path` };
	} else {
		resolved = command;
	}
	const args = raw.args;
	if (args !== undefined && (!Array.isArray(args) || args.some(arg => typeof arg !== "string"))) {
		return { error: `"args" must be an array of strings` };
	}
	const extensions = raw.extensions;
	if (extensions !== undefined) {
		// This client implements no handler namespace; it checks only the shape §8.1 requires.
		if (!isRecord(extensions)) return { error: `"extensions" must be an object` };
		for (const namespace in extensions) {
			if (!isRecord(extensions[namespace])) return { error: `"extensions.${namespace}" must be an object` };
		}
	}
	return {
		handler: {
			command: resolved,
			args: ((args as string[] | undefined) ?? []).map(arg => expandPlaceholders(arg, pluginRoot, pluginData)),
		},
	};
}

/** Parse and validate a plugin's `hooks.json` (spec §7.3.1–§7.3.2). */
export async function parseAgentPluginHooks(
	raw: string,
	options: AgentPluginHooksOptions,
): Promise<AgentPluginHooksResult> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { status: "disabled", reason: "hooks.json is not valid JSON" };
	}
	if (!isRecord(parsed)) return { status: "disabled", reason: "hooks.json must be a JSON object" };
	const schemaError = agentPluginComponentSchemaError(parsed.$schema, "hooks", options.specVersion);
	if (schemaError !== null) return { status: "disabled", reason: schemaError };
	for (const key in parsed) {
		if (key !== "$schema" && key !== "hooks") {
			return { status: "disabled", reason: `hooks.json has unknown top-level field "${key}"` };
		}
	}
	const hooks = parsed.hooks;
	if (!isRecord(hooks)) return { status: "disabled", reason: `"hooks" must be an object` };

	const handlers: PortableHookPlugin["handlers"] = {};
	const warnings: string[] = [];
	for (const event in hooks) {
		const entries = hooks[event];
		if (!isPortableHookEvent(event)) {
			warnings.push(`Skipping hooks member "${event}": not an Agent Plugins hook event`);
			continue;
		}
		if (!Array.isArray(entries) || entries.length === 0) {
			warnings.push(`Skipping hooks member "${event}": must be a non-empty array of handlers`);
			continue;
		}
		const valid: PortableHookHandler[] = [];
		for (const [index, entry] of entries.entries()) {
			const result = await parseHandler(entry, options);
			if ("error" in result) {
				warnings.push(`Skipping ${event} handler ${index}: ${result.error}`);
				continue;
			}
			valid.push(result.handler);
		}
		if (valid.length > 0) handlers[event] = valid;
	}
	return { status: "ok", handlers, warnings };
}
