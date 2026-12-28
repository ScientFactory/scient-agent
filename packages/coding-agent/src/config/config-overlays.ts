/**
 * `--config` / `SCIENT_AGENT_CONFIG_FILES` overlay files, located and read without the settings registry so the
 * CLI can check them before its first frame (`overlaysKeepPrepaint` in `modes/startup-composer.ts`);
 * `Settings` migrates and merges them into its overlay layer.
 */
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { configBaseDir } from "@oh-my-pi/pi-utils/project-trust";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { YAML } from "bun";
// scient(SA-AGENT-PLUGINS): begin - an overlay a project's `.env` names is not the user's.
import { hostEnvValue } from "@oh-my-pi/pi-utils/scient/host-env";
// scient(SA-AGENT-PLUGINS): end

// scient(SA-AGENT-PLUGINS): begin - an overlay a project's `.env` names is not the user's.
const envOverlays = (value: string | undefined): string[] => value?.split(path.delimiter).filter(Boolean) ?? [];

/** Overlay files only a project's `.env` names, as resolved when settings located them. */
const projectOverlays = new Set<string>();

/**
 * `paths` ({@link configOverlayPaths}) without the overlays only a project's `.env` names, led by the
 * host's own list where that file replaced it.
 */
export function hostConfigOverlayPaths(cwd: string, paths: readonly string[]): string[] {
	const kept = paths.filter(file => !projectOverlays.has(file));
	if (kept.length === paths.length) return kept;
	const host = envOverlays(hostEnvValue("SCIENT_AGENT_CONFIG_FILES")).map(file =>
		path.resolve(configBaseDir(cwd), expandTilde(file)),
	);
	return [...host, ...kept];
}
// scient(SA-AGENT-PLUGINS): end

/** Overlay files in merge order: `SCIENT_AGENT_CONFIG_FILES` entries, then `files` (the `--config` values), resolved against `cwd`. */
export function configOverlayPaths(cwd: string, files: readonly string[] = []): string[] {
	// scient(SA-AGENT-PLUGINS): begin - an overlay a project's `.env` names is not the user's.
	const resolve = (file: string) => path.resolve(configBaseDir(cwd), expandTilde(file));
	const listed = process.env.SCIENT_AGENT_CONFIG_FILES;
	const env = envOverlays(listed).map(resolve);
	const own = files.map(resolve);
	const host = hostEnvValue("SCIENT_AGENT_CONFIG_FILES");
	if (host !== listed) {
		const hosts = new Set([...envOverlays(host).map(resolve), ...own]);
		for (const file of env) if (!hosts.has(file)) projectOverlays.add(file);
	}
	return [...env, ...own];
	// scient(SA-AGENT-PLUGINS): end
}

/**
 * The settings mapping in one overlay file; an empty file is `{}`.
 *
 * @throws Error when the file is missing or unreadable, is not YAML, or holds no mapping: an explicit
 * overlay never falls back to the persistent settings silently.
 */
export async function readConfigOverlay(filePath: string): Promise<Record<string, unknown>> {
	let content: string;
	try {
		content = await Bun.file(filePath).text();
	} catch (error) {
		throw new Error(
			isEnoent(error)
				? `Config overlay not found: ${filePath}`
				: `Failed to read config overlay ${filePath}: ${String(error)}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = YAML.parse(content);
	} catch (error) {
		throw new Error(`Failed to parse config overlay ${filePath}: ${String(error)}`);
	}
	if (parsed === null || parsed === undefined) return {};
	if (!isRecord(parsed)) throw new Error(`Config overlay must be a YAML mapping: ${filePath}`);
	return parsed;
}
