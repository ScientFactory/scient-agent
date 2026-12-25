/**
 * Agent Plugins versions this client implements (https://agent-plugins.org).
 *
 * Spec §5.2 lets a client map several canonical `$schema` identifiers to one
 * implementation only when it explicitly recognizes those versions as
 * compatible. 1.1.0 is a superset of 1.0.0: it adds manifest metadata
 * (`displayName`, `privacyPolicyUrl`, `termsOfServiceUrl`), per-server MCP
 * `extensions`, and the portable hooks component. A 1.0.0 package therefore
 * loads with 1.0.0 validation rules (its closed schemas still reject the 1.1
 * additions) and runs on the same implementation. Any other version is
 * rejected, never guessed at.
 */

/** Every Agent Plugins version this client implements, oldest first. */
export const AGENT_PLUGIN_VERSIONS = ["1.0.0", "1.1.0"] as const;

export type AgentPluginVersion = (typeof AGENT_PLUGIN_VERSIONS)[number];

/** The component documents whose `$schema` names an Agent Plugins version (spec §10.1). */
export type AgentPluginSchemaDocument = "plugin" | "mcp" | "hooks";

/** Prefix shared by every Agent Plugins canonical schema identifier, across spec versions. */
export const AGENT_PLUGIN_SCHEMA_PREFIX = "https://agent-plugins.org/schemas/";

/** Canonical `$schema` identifier of `document` for `version`. */
export function agentPluginSchemaId(version: AgentPluginVersion, document: AgentPluginSchemaDocument): string {
	return `${AGENT_PLUGIN_SCHEMA_PREFIX}${version}/${document}.schema.json`;
}

/**
 * The version a `$schema` value names for `document`: a supported version, `unsupported` for an
 * Agent Plugins identifier this client does not implement (a later release, or a different
 * document's schema), or `none` when the value does not claim Agent Plugins at all.
 */
export function agentPluginSchemaVersion(
	schema: unknown,
	document: AgentPluginSchemaDocument,
): AgentPluginVersion | "unsupported" | "none" {
	if (typeof schema !== "string" || !schema.startsWith(AGENT_PLUGIN_SCHEMA_PREFIX)) return "none";
	for (const version of AGENT_PLUGIN_VERSIONS) {
		if (schema === agentPluginSchemaId(version, document)) return version;
	}
	return "unsupported";
}

/** What a targeted version adds to the 1.0.0 baseline; later versions keep earlier additions. */
export interface AgentPluginVersionFeatures {
	/** `displayName`, `privacyPolicyUrl` and `termsOfServiceUrl` in `plugin.json` (1.1.0). */
	manifestPresentation: boolean;
	/** The optional per-server `extensions` object in `mcp.json` (1.1.0). */
	mcpServerExtensions: boolean;
	/** The portable hooks component, `hooks.json` (1.1.0). */
	hooks: boolean;
}

export function agentPluginVersionFeatures(version: AgentPluginVersion): AgentPluginVersionFeatures {
	const is11 = version === "1.1.0";
	return { manifestPresentation: is11, mcpServerExtensions: is11, hooks: is11 };
}

/**
 * Check a component document's `$schema` against the version the plugin's manifest targets
 * (spec §10.1). Returns the reason the component is disabled, or `null` when it matches.
 */
export function agentPluginComponentSchemaError(
	schema: unknown,
	document: Exclude<AgentPluginSchemaDocument, "plugin">,
	manifestVersion: AgentPluginVersion,
): string | null {
	const file = `${document}.json`;
	const version = agentPluginSchemaVersion(schema, document);
	if (version === manifestVersion) return null;
	if (version === "none") {
		return `${file} $schema must be ${agentPluginSchemaId(manifestVersion, document)}`;
	}
	if (version === "unsupported") return `${file} targets an unsupported Agent Plugins version ($schema: ${schema})`;
	return `${file} targets Agent Plugins ${version} but plugin.json targets ${manifestVersion}`;
}
