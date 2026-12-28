/**
 * One portable hook invocation (Agent Plugins §7.3.3): a fresh handler process in the plugin
 * root, one JSON object on standard input, and either no opinion (empty output) or exactly one
 * JSON object on standard output. Anything else — a launch error, a nonzero exit, a timeout,
 * oversized or malformed output — is a handler failure, never a decision.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, postmortem, ptree } from "@oh-my-pi/pi-utils";
import { redactMemorySecrets } from "../../memory-backend/redact";
import type { PortableHookHandler, PortableHookPlugin } from "../../discovery/agent-plugin-hooks-format";

const IS_WINDOWS = process.platform === "win32";

/** Implementation-defined limits (spec §7.3.3); exceeding one is a handler failure. */
export const PORTABLE_HOOK_TIMEOUT_MS = 10 * 60_000;
export const PORTABLE_HOOK_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** How long a handler that exited may leave its output open, through a process it started. */
export const OUTPUT_GRACE_MS = 1_000;
const STDERR_TAIL_CHARS = 2048;

export type HandlerOutcome =
	| { kind: "none" }
	| { kind: "result"; value: Record<string, unknown> }
	/** `message` names what went wrong; `detail` is what the handler wrote to standard error, if any. */
	| { kind: "failure"; message: string; detail?: string };

export interface InvokeOptions {
	/** Base environment; `PLUGIN_ROOT`/`PLUGIN_DATA` are set over it. */
	env: Record<string, string>;
	timeoutMs?: number;
	maxOutputBytes?: number;
	signal?: AbortSignal;
}

/** Set `name` to `value`, replacing entries that the platform treats as the same name (spec §9.1). */
function setEnv(env: Record<string, string>, name: string, value: string): void {
	if (IS_WINDOWS) {
		for (const key of Object.keys(env)) if (key.toUpperCase() === name) delete env[key];
	}
	env[name] = value;
}

function getEnv(env: Record<string, string>, name: string): string | undefined {
	if (!IS_WINDOWS) return env[name];
	const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name);
	return key === undefined ? undefined : env[key];
}

/** What a handler can be on Windows: a program, or a batch file run through cmd.exe. */
const WINDOWS_LAUNCHABLE = [".com", ".exe", ".bat", ".cmd"];

/**
 * The files Windows can launch for a plugin-relative command. `./hooks/check` is check.exe,
 * check.cmd, … in PATHEXT order, never the extensionless `check` a package ships beside it for
 * POSIX. PATHEXT's script types (.js, .vbs, .wsf, …) need a script host, so they are never tried.
 */
export function windowsExecutableCandidates(command: string, pathExt: string | undefined): string[] {
	if (WINDOWS_LAUNCHABLE.includes(path.extname(command).toLowerCase())) return [command];
	const listed = (pathExt ?? "")
		.split(";")
		.map(extension => extension.trim().toLowerCase())
		.filter(extension => WINDOWS_LAUNCHABLE.includes(extension));
	const extensions = listed.length > 0 ? [...new Set(listed)] : WINDOWS_LAUNCHABLE;
	return extensions.map(extension => `${command}${extension}`);
}

/** Resolve the configured executable by the platform's rules; `undefined` when nothing launchable is found. */
function resolveExecutable(command: string, env: Record<string, string>, cwd: string): string | undefined {
	if (!path.isAbsolute(command)) return Bun.which(command, { PATH: getEnv(env, "PATH") ?? "", cwd }) ?? undefined;
	const candidates = IS_WINDOWS ? windowsExecutableCandidates(command, getEnv(env, "PATHEXT")) : [command];
	return candidates.find(candidate => fs.existsSync(candidate));
}

// cmd.exe metacharacters, escaped with `^` (the cross-spawn rules for batch shims).
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

function quoteCmdArgument(arg: string): string {
	const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
	// A batch file re-parses its arguments, so metacharacters are escaped twice.
	return quoted.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}

/** The argv that launches `executable` with `args`, through cmd.exe for a Windows batch file. */
function launchArgv(
	executable: string,
	args: readonly string[],
	env: Record<string, string>,
): { cmd: string[]; verbatim: boolean } {
	if (!IS_WINDOWS || !/\.(cmd|bat)$/i.test(executable)) return { cmd: [executable, ...args], verbatim: false };
	const line = [executable.replace(CMD_META, "^$1"), ...args.map(quoteCmdArgument)].join(" ");
	return { cmd: [getEnv(env, "ComSpec") ?? "cmd.exe", "/d", "/s", "/c", `"${line}"`], verbatim: true };
}

/** The last bytes of the handler's diagnostics, for a failure message. */
function stderrTail(child: ptree.ChildProcess): string {
	const text = redactMemorySecrets(child.peekStderr().trim());
	return text.length > STDERR_TAIL_CHARS ? text.slice(-STDERR_TAIL_CHARS) : text;
}

/** Launch one handler with `input` and classify what it returned. */
export async function invokePortableHookHandler(
	plugin: Pick<PortableHookPlugin, "root" | "data">,
	handler: PortableHookHandler,
	input: Record<string, unknown>,
	options: InvokeOptions,
): Promise<HandlerOutcome> {
	let payload: Buffer;
	try {
		payload = Buffer.from(`${JSON.stringify(input)}\n`, "utf8");
	} catch (error) {
		return { kind: "failure", message: `could not encode its input: ${String(error)}` };
	}
	const env = { ...options.env };
	setEnv(env, "PLUGIN_ROOT", plugin.root);
	setEnv(env, "PLUGIN_DATA", plugin.data);
	const executable = resolveExecutable(handler.command, env, plugin.root);
	if (executable === undefined) return { kind: "failure", message: `command not found: ${handler.command}` };
	if (options.signal?.aborted) return { kind: "failure", message: "cancelled before launch" };

	const { cmd, verbatim } = launchArgv(executable, handler.args, env);
	// They end a cmd.exe command line early.
	if (verbatim && [executable, ...handler.args].some(token => /[\0\r\n]/.test(token))) {
		return { kind: "failure", message: "a batch command and its arguments cannot contain NUL, CR or LF" };
	}
	// Stopping a handler stops everything it started: a launcher (a `.cmd` shim, `sh` without
	// `exec`) leaves the real handler as a grandchild that holds the output pipe.
	const stopper = new AbortController();
	let child: ptree.ChildProcess;
	try {
		child = ptree.spawn(cmd, {
			cwd: plugin.root,
			env,
			stdin: payload,
			signal: stopper.signal,
			// A POSIX handler leads its own process group, so the whole group is signalled.
			detached: !IS_WINDOWS,
			...(verbatim ? { windowsVerbatimArguments: true } : {}),
		});
	} catch (error) {
		return { kind: "failure", message: `failed to launch ${handler.command}: ${String(error)}` };
	}

	let stopped: string | undefined;
	const stop = (reason: string) => {
		if (stopped !== undefined) return;
		stopped = reason;
		stopper.abort(new Error(reason));
	};
	const timeoutMs = options.timeoutMs ?? PORTABLE_HOOK_TIMEOUT_MS;
	const timer = setTimeout(() => stop(`timed out after ${timeoutMs}ms`), timeoutMs);
	const onAbort = () => stop("cancelled");
	options.signal?.addEventListener("abort", onAbort, { once: true });
	// A handler still running when the agent exits is stopped with it.
	const cancelExitCleanup = postmortem.register(`portable-hook:${child.pid}`, () => stop("the agent exited"));
	// The handler's answer is complete once it exits. A process it left behind may hold its pipes
	// open; stop that process then, and keep the answer. Timed from the process itself: ptree
	// reports a failed exit only once stderr closes, which is what such a process prevents.
	let graceTimer: NodeJS.Timeout | undefined;
	const onExit = () => {
		graceTimer = setTimeout(() => stopper.abort(new Error("the handler exited")), OUTPUT_GRACE_MS);
	};
	child.proc.exited.then(onExit, onExit);
	try {
		const limit = options.maxOutputBytes ?? PORTABLE_HOOK_MAX_OUTPUT_BYTES;
		const bytes = await child.readStdoutBytes(size => {
			if (size <= limit) return true;
			stop("exceeded the output size limit");
			return false;
		});
		let exitCode: number | undefined;
		try {
			exitCode = await child.exited;
		} catch {
			// Killed: by this function (reported below) or by something else. A handler that had
			// exited by then, leaving a process to stop, keeps its own status.
			exitCode = child.proc.exitCode ?? undefined;
		}
		if (stopped !== undefined) return { kind: "failure", message: stopped };
		if (exitCode === undefined) return { kind: "failure", message: "was killed before it finished" };
		if (exitCode !== 0) {
			const detail = stderrTail(child);
			return { kind: "failure", message: `exited with status ${exitCode}`, ...(detail ? { detail } : {}) };
		}
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			return { kind: "failure", message: "wrote output that is not UTF-8" };
		}
		// JSON whitespace only: no opinion. `{}` is not (spec §7.3.3).
		if (/^[ \t\n\r]*$/.test(text)) return { kind: "none" };
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			return { kind: "failure", message: "wrote output that is not exactly one JSON object" };
		}
		if (!isRecord(value)) return { kind: "failure", message: "wrote output that is not exactly one JSON object" };
		return { kind: "result", value };
	} finally {
		clearTimeout(timer);
		clearTimeout(graceTimer);
		options.signal?.removeEventListener("abort", onAbort);
		cancelExitCleanup();
	}
}
