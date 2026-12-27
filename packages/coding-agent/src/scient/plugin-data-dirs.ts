/**
 * The Agent Plugins packages whose hooks a host runs in Scient Agent, and their data directories.
 *
 * A host that installs a package for several agents keeps one `PLUGIN_DATA` directory for it
 * (Agent Plugins §9.1), so every agent sees the same plugin state. It lists each package in
 * `SCIENT_AGENT_PLUGIN_DATA_DIRS`, a JSON object mapping the package's absolute root to an absolute
 * data directory. A listed package contributes its portable hooks, run with that directory as
 * `PLUGIN_DATA`; the listing loads nothing else, because the host delivers the package's skills
 * and MCP servers itself. A listed root that also reaches the agent another way (`--plugin-dir`, a
 * registry install) is the same package: it loads once, and its MCP servers use the same directory.
 * Any other root keeps the directory Scient Agent derives for it. A value from a project's `.env`
 * is ignored: only the host uses this map, and a package it lists wins over any other of its name. Where
 * the system does not tell whose value it is, the listing counts, but wins over nothing the user set up.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { hostEnvValue, possibleHostEnvValue } from "@oh-my-pi/pi-utils/scient/host-env";

export const PLUGIN_DATA_DIRS_ENV = "SCIENT_AGENT_PLUGIN_DATA_DIRS";

export interface HostPluginDataDirs {
	/** Whether the listing is known to be the host's own. */
	readonly certain: boolean;
	/** The roots the host listed, as normalized absolute paths in the host's own spelling. */
	readonly roots: readonly string[];
	/** Whether `a` and `b` name the same plugin root. */
	sameRoot(a: string, b: string): boolean;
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
	const dirs = new Map<string, { root: string; dir: string }>();
	const warnings: string[] = [];
	const own = env === process.env;
	const raw = (own ? possibleHostEnvValue(PLUGIN_DATA_DIRS_ENV) : env[PLUGIN_DATA_DIRS_ENV])?.trim();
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
				dirs.set(rootKey(root), { root: path.resolve(root), dir: path.resolve(dir) });
			}
		}
	}
	return {
		certain: !own || !raw || hostEnvValue(PLUGIN_DATA_DIRS_ENV) !== undefined,
		roots: [...dirs.values()].map(entry => entry.root),
		sameRoot: (a, b) => rootKey(a) === rootKey(b),
		lookup: root => dirs.get(rootKey(root))?.dir,
		warnings,
	};
}
