/**
 * Agent Plugins tool profiles (spec §7.3.6–§7.3.7): the portable view of a pending or completed
 * tool call. A tool declares its own profile with {@link PortableProfiledTool}, because only the
 * tool knows its defined operation; a name or similar-looking input never decides it.
 */
import * as path from "node:path";
import type { UserContentBlock } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";

/** One requested file modification (spec §7.3.6 `file.modify`). */
export type PortableFileOperation =
	| { kind: "edit" | "write" | "delete"; path: string }
	| { kind: "move"; from: string; to: string };

/** The portable view of a pending call: at most one profile per event. */
export type PortableToolProfile =
	| { name: "mcp"; input: { name: string; arguments: Record<string, unknown> } }
	| { name: "shell"; input: { command: string } }
	| { name: "file.read"; input: { path: string } }
	| { name: "file.modify"; input: { operations: PortableFileOperation[] } }
	| { name: "web.fetch"; input: { url: string } }
	| { name: "web.search"; input: { queries: string[] } };

/** A tool that can state which portable profile, if any, a call with `args` matches. */
export interface PortableProfiledTool {
	portableToolProfile(args: Record<string, unknown>): PortableToolProfile | undefined;
}

export function isPortableProfiledTool(tool: unknown): tool is PortableProfiledTool {
	return typeof (tool as Partial<PortableProfiledTool> | null | undefined)?.portableToolProfile === "function";
}

/** The profile a tool declares for `args`; a throwing or absent declaration means none applies. */
export function pendingToolProfile(tool: unknown, args: Record<string, unknown>): PortableToolProfile | undefined {
	if (!isPortableProfiledTool(tool)) return undefined;
	try {
		return tool.portableToolProfile(args);
	} catch {
		return undefined;
	}
}

/** `file.read` or `web.fetch` for a target, or none: only one absolute file or one http(s) URL qualifies. */
export function readTargetProfile(
	target: string | undefined,
	kind: "file" | "url",
): Extract<PortableToolProfile, { name: "file.read" | "web.fetch" }> | undefined {
	if (target === undefined) return undefined;
	if (kind === "url") {
		let url: URL;
		try {
			url = new URL(target);
		} catch {
			return undefined;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return { name: "web.fetch", input: { url: url.href } };
	}
	return isPlainFilePath(target) ? { name: "file.read", input: { path: target } } : undefined;
}

/**
 * Whether `target` names one file by absolute path. A directory key carries a trailing separator,
 * and a container member (`a.zip:dir/f`, `db.sqlite:table`) is not a filesystem file.
 */
export function isPlainFilePath(target: string): boolean {
	if (!path.isAbsolute(target) || /[\\/]$/.test(target)) return false;
	return !target.slice(path.parse(target).root.length).includes(":");
}

/** `file.modify` when every operation names files by absolute path; any other target means the profile does not apply. */
export function fileModifyProfile(
	operations: PortableFileOperation[],
): Extract<PortableToolProfile, { name: "file.modify" }> | undefined {
	if (operations.length === 0) return undefined;
	const valid = operations.every(op =>
		op.kind === "move" ? isPlainFilePath(op.from) && isPlainFilePath(op.to) : isPlainFilePath(op.path),
	);
	return valid ? { name: "file.modify", input: { operations } } : undefined;
}

/** The completed tool result as the agent receives it. */
export interface CompletedToolOutcome {
	content: readonly UserContentBlock[];
	details: unknown;
	isError: boolean;
}

function joinedText(content: readonly UserContentBlock[]): string {
	return content
		.filter((block): block is Extract<UserContentBlock, { type: "text" }> => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function numberField(value: unknown, key: string): number | undefined {
	const field = isRecord(value) ? value[key] : undefined;
	return typeof field === "number" && Number.isInteger(field) ? field : undefined;
}

/**
 * The PostToolUse `tool_profile.result` for a completed call, or `undefined` when the profile must
 * be omitted because a required field (an exit code, an HTTP status) is not available (spec §7.3.7).
 */
export function completedProfileResult(
	profile: PortableToolProfile,
	outcome: CompletedToolOutcome,
): Record<string, unknown> | undefined {
	const errorText = () => ({ error: joinedText(outcome.content) });
	switch (profile.name) {
		case "mcp": {
			const content: Record<string, unknown>[] = [];
			for (const block of outcome.content) {
				if (block.type === "text") content.push({ type: "text", text: block.text });
				else if (block.type === "image")
					content.push({ type: "image", data: block.data, mimeType: block.mimeType });
			}
			const structured = isRecord(outcome.details) ? outcome.details.structuredContent : undefined;
			return {
				content,
				...(isRecord(structured) ? { structuredContent: structured } : {}),
				...(outcome.isError ? { isError: true } : {}),
			};
		}
		case "shell": {
			const exitCode = numberField(outcome.details, "exitCode");
			if (exitCode === undefined) return undefined;
			return { output: joinedText(outcome.content), exit_code: exitCode };
		}
		case "file.read": {
			if (outcome.isError) return errorText();
			const content: Record<string, unknown>[] = [];
			for (const block of outcome.content) {
				if (block.type === "text") content.push({ type: "text", text: block.text });
				else if (block.type === "image")
					content.push({ type: "binary", media_type: block.mimeType, data: block.data });
			}
			return { content };
		}
		case "file.modify":
			return outcome.isError ? errorText() : {};
		case "web.fetch":
			// The read tool does not report the HTTP status of the page it returns.
			return undefined;
		case "web.search": {
			if (outcome.isError) return errorText();
			const response = isRecord(outcome.details) ? outcome.details.response : undefined;
			const sources = isRecord(response) ? response.sources : undefined;
			if (!Array.isArray(sources)) return undefined;
			const items: Record<string, string>[] = [];
			for (const source of sources) {
				if (!isRecord(source) || typeof source.url !== "string" || source.url.length === 0) continue;
				items.push({
					url: source.url,
					title: typeof source.title === "string" ? source.title : "",
					...(typeof source.snippet === "string" && source.snippet.length > 0 ? { snippet: source.snippet } : {}),
				});
			}
			return { items };
		}
	}
}
