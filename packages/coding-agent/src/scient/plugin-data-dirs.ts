/**
 * Data directories a host chooses for the Agent Plugins it loads with `--plugin-dir`.
 *
 * A host that installs a package for several agents keeps one `PLUGIN_DATA` directory for it
 * (Agent Plugins §9.1), so every agent sees the same plugin state. It names that directory per
 * plugin root in `SCIENT_AGENT_PLUGIN_DATA_DIRS`, a JSON object mapping an absolute plugin root to
 * an absolute data directory. A listed root's MCP servers and hooks get that directory; any other
 * root keeps the directory Scient Agent derives for it.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";

export const PLUGIN_DATA_DIRS_ENV = "SCIENT_AGENT_PLUGIN_DATA_DIRS";

export interface HostPluginDataDirs {
	/** The data directory the host chose for a plugin root, if it named that root. */
	lookup(root: string): string | undefined;
	/** One line for each part of the host's value that was ignored. */
	warnings: string[];
}

/** Roots compare as normalized absolute paths; Windows paths ignore case. */
function rootKey(root: string): string {
	const normalized = path.resolve(root);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** The host's choices in {@link PLUGIN_DATA_DIRS_ENV}; an unset variable names none. */
export function hostPluginDataDirs(env: Record<string, string | undefined> = process.env): HostPluginDataDirs {
	const dirs = new Map<string, string>();
	const warnings: string[] = [];
	const raw = env[PLUGIN_DATA_DIRS_ENV]?.trim();
	if (raw) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {}
		if (!isRecord(parsed)) {
			warnings.push(
				`Ignoring ${PLUGIN_DATA_DIRS_ENV}: it is not a JSON object mapping plugin roots to data directories`,
			);
		} else {
			for (const [root, dir] of Object.entries(parsed)) {
				if (!path.isAbsolute(root) || typeof dir !== "string" || !path.isAbsolute(dir)) {
					warnings.push(
						`Ignoring ${PLUGIN_DATA_DIRS_ENV} entry ${JSON.stringify(root)}: the plugin root and its data directory must be absolute paths`,
					);
					continue;
				}
				dirs.set(rootKey(root), path.resolve(dir));
			}
		}
	}
	return { lookup: root => dirs.get(rootKey(root)), warnings };
}
