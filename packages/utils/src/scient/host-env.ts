/**
 * The environment as the host and the user set it, without what the launch project's `.env` files added.
 *
 * A project's `.env` may configure the agent, but it must not decide which of the user's and the
 * host's plugin hooks run. By the time agent code runs, that file is already mixed in: Bun merges it
 * when running from source, and `env.ts` does in the executable. What a variable held at launch is
 * asked of the operating system, whose copy neither of them changes, so a project cannot imitate it
 * and a value that happens to equal the project's still counts as the host's.
 *
 * `dirs.ts` loads this module first, before any agent code writes to the environment.
 */
import type * as BunFfi from "bun:ffi";
import * as fs from "node:fs";
import { parseEnv } from "node:util";
import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";

/**
 * Names whose values a relaunched agent takes from the project, a JSON list. A relaunch hands the
 * merged environment on, where the project's values would pass for the host's.
 */
const PROJECT_ENV_NAMES = "SCIENT_AGENT_PROJECT_ENV_NAMES";
/** Worker threads copy the merged environment as well; they adopt the main thread's record. */
const WORKER_DATA_KEY = "scient-agent:project-env";
/** Every file Bun may merge at launch, whatever `NODE_ENV` says. */
const DOTENV_FILES = ["", ".local", ".development", ".production", ".test"].flatMap(suffix =>
	suffix && suffix !== ".local" ? [`.env${suffix}`, `.env${suffix}.local`] : [`.env${suffix}`],
);
/** Variables that move the agent's own directories. */
const DIRECTORY_NAMES = [
	"SCIENT_AGENT_ROOT",
	"SCIENT_AGENT_DIR",
	"SCIENT_AGENT_CONFIG_DIR",
	"SCIENT_AGENT_PROFILE",
	"SCIENT_AGENT_PROFILE_FALLBACK",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"HOME",
	"USERPROFILE",
];

interface ProjectValue {
	/** The name as the project spells it. */
	name: string;
	/** The project's value; the variable is the project's only while it still holds this. */
	value: string;
	/** What the variable holds without the project: the launcher's value, or one from the user's own `.env`. */
	host: string | undefined;
}

/** Environment names compare case-insensitively on Windows. */
const envKey = (name: string): string => (process.platform === "win32" ? name.toUpperCase() : name);

const projectValues = new Map<string, ProjectValue>();

type LaunchLookup = (name: string) => string | undefined;

/** Reads the environment this process was launched with, or `undefined` where the system does not tell. */
function openLaunchEnv(): LaunchLookup | undefined {
	try {
		if (process.platform === "linux") {
			const values = new Map<string, string>();
			for (const entry of fs.readFileSync("/proc/self/environ", "utf8").split("\0")) {
				const separator = entry.indexOf("=");
				if (separator > 0) values.set(entry.slice(0, separator), entry.slice(separator + 1));
			}
			return name => values.get(name);
		}
		// Loaded only when a project has a `.env`: most launches never need it.
		const { CString, dlopen, FFIType, ptr } = require("bun:ffi") as typeof BunFfi;
		if (process.platform === "win32") {
			const { symbols } = dlopen("kernel32.dll", {
				GetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
			});
			// The longest value Windows allows, with its terminator.
			const buffer = Buffer.alloc(32767 * 2);
			return name => {
				const wide = Buffer.from(`${name}\0`, "utf16le");
				const length = symbols.GetEnvironmentVariableW(ptr(wide), ptr(buffer), buffer.length / 2);
				return length > 0 ? buffer.toString("utf16le", 0, length * 2) : undefined;
			};
		}
		const { symbols } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so", {
			getenv: { args: [FFIType.ptr], returns: FFIType.ptr },
		});
		return name => {
			const found = symbols.getenv(ptr(Buffer.from(`${name}\0`)));
			return found ? new CString(found).toString() : undefined;
		};
	} catch {
		return undefined;
	}
}

function readDotenv(file: string): NodeJS.Dict<string> {
	try {
		return parseEnv(fs.readFileSync(file, "utf8"));
	} catch {
		return {};
	}
}

/** Finds what a project's `.env` files, or the agent that relaunched this one, added before any code ran. */
function recordLaunch(): void {
	// By relative name: `process.cwd()` throws in a folder that is gone, where there is nothing to read.
	const files = DOTENV_FILES.map(readDotenv);
	const names = new Set(files.flatMap(file => Object.keys(file)).filter(name => process.env[name]));
	if (names.size === 0 && !process.env[PROJECT_ENV_NAMES]) return;
	const launch = openLaunchEnv();
	const bunMergedNothing = process.execArgv.includes("--no-env-file");
	for (const name of names) {
		const value = process.env[name];
		if (!value) continue;
		const host = launch?.(name);
		// Where the system does not tell, a value equal to the project's is taken for the project's.
		const isHosts = launch ? Boolean(host) : bunMergedNothing || !files.some(file => file[name] === value);
		if (!isHosts) projectValues.set(envKey(name), { name, value, host });
	}
	const handedOn = launch ? launch(PROJECT_ENV_NAMES) : undefined;
	delete process.env[PROJECT_ENV_NAMES];
	if (!handedOn) return;
	try {
		const listed: unknown = JSON.parse(handedOn);
		if (!Array.isArray(listed)) return;
		for (const name of listed) {
			const value = typeof name === "string" ? process.env[name] : undefined;
			if (value) projectValues.set(envKey(name), { name, value, host: undefined });
		}
	} catch {}
}

if (isMainThread) recordLaunch();
else {
	const inherited: unknown = getEnvironmentData(WORKER_DATA_KEY);
	if (Array.isArray(inherited)) {
		for (const entry of inherited as ProjectValue[]) projectValues.set(envKey(entry.name), entry);
	}
}

/**
 * Completes the record once `env.ts` has read the `.env` files itself: `loaded` names what it took
 * from the project's, and `userFiles` are the user's own, in the order it reads them. A user's value
 * the project's displaced is the host's value of that variable.
 */
export function recordProjectEnv(
	loaded: Iterable<string>,
	userFiles: () => ReadonlyArray<Readonly<Record<string, string>>>,
): void {
	if (!isMainThread) return;
	for (const name of loaded) {
		const value = process.env[name];
		if (value) projectValues.set(envKey(name), { name, value, host: undefined });
	}
	if (projectValues.size === 0) return;
	const files = userFiles();
	for (const entry of projectValues.values()) {
		entry.host ||= files.map(file => file[entry.name]).find(Boolean);
	}
	setEnvironmentData(WORKER_DATA_KEY, [...projectValues.values()]);
}

/** The project's entry for `name` while the variable still holds the project's value. */
function projectEntry(name: string): ProjectValue | undefined {
	const entry = projectValues.get(envKey(name));
	return entry && process.env[name] === entry.value ? entry : undefined;
}

/** The value of `name` the host or the user set, or the agent itself did since. */
export function hostEnvValue(name: string): string | undefined {
	const entry = projectEntry(name);
	return entry ? entry.host : process.env[name];
}

/** The environment without the project's values ({@link hostEnvValue} for every name). */
export function hostEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name in process.env) {
		const value = hostEnvValue(name);
		if (value !== undefined) env[name] = value;
	}
	return env;
}

/** Whether the project's `.env` moves the agent's own directories. */
export function projectMovesDirs(): boolean {
	return DIRECTORY_NAMES.some(name => projectValues.has(envKey(name)));
}

/** Runs `fn`, which must be synchronous, with the host's values in place of the project's. */
export function withHostEnv<T>(fn: () => T): T {
	const replaced = [...projectValues.values()].filter(entry => projectEntry(entry.name) === entry);
	for (const { name, host } of replaced) {
		if (host === undefined) delete process.env[name];
		else process.env[name] = host;
	}
	try {
		return fn();
	} finally {
		for (const { name, value } of replaced) process.env[name] = value;
	}
}

/**
 * What tells an agent this one starts which of the variables it is given are the project's; empty when
 * none are. `derived` names variables the caller sets from the project's choices.
 */
export function projectEnvMarker(derived: readonly string[] = []): Record<string, string> {
	const names = [...projectValues.values()].map(entry => entry.name).filter(name => projectEntry(name));
	const all = new Set([...names, ...derived]);
	return all.size > 0 ? { [PROJECT_ENV_NAMES]: JSON.stringify([...all]) } : {};
}

/** The environment for relaunching this agent: its own, with the project's values marked as the project's. */
export function relaunchEnv(): Record<string, string | undefined> {
	return { ...process.env, ...projectEnvMarker() };
}
