/**
 * The portable `tool_profile` each real tool declares (Agent Plugins §7.3.6): the built-in tools,
 * and an MCP tool through the custom-tool bridge and adapter a real session registers it with.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { RegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { wrapRegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { pendingToolProfile } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/tool-profiles";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { MCPServerConnection } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { customToolToDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileToolSession } from "../helpers/Ucodingagen26";

let temp: TempDir;
let cwd: string;

beforeEach(() => {
	temp = TempDir.createSync("portable-hook-profiles-");
	cwd = fs.realpathSync(temp.path());
	fs.mkdirSync(path.join(cwd, "MixedCase"));
	fs.writeFileSync(path.join(cwd, "MixedCase", "Notes.TXT"), "hello\n");
});
afterEach(() => {
	temp.removeSync();
});

const session = () => fileToolSession(cwd);
const inCwd = (...parts: string[]) => path.join(cwd, ...parts);

describe("file.read", () => {
	it("names the file the call reads by absolute path, in the case the call wrote it", () => {
		const read = new ReadTool(session());
		expect(pendingToolProfile(read, { path: "MixedCase/Notes.TXT" })).toEqual({
			name: "file.read",
			input: { path: inCwd("MixedCase", "Notes.TXT") },
		});
		// A line selector picks part of the same file.
		expect(pendingToolProfile(read, { path: "MixedCase/Notes.TXT:1-1" })).toEqual({
			name: "file.read",
			input: { path: inCwd("MixedCase", "Notes.TXT") },
		});
	});

	it("declares none for a folder, an archive or its member, a list of paths or an internal URL", () => {
		const read = new ReadTool(session());
		fs.writeFileSync(inCwd("bundle.zip"), "");
		for (const target of ["MixedCase", "bundle.zip", "bundle.zip:inner/file.txt", "a.txt;b.txt", "skill://x"]) {
			expect(pendingToolProfile(read, { path: target })).toBeUndefined();
		}
	});

	it("names a web page read as web.fetch", () => {
		expect(pendingToolProfile(new ReadTool(session()), { path: "https://example.com/docs" })).toEqual({
			name: "web.fetch",
			input: { url: "https://example.com/docs" },
		});
	});
});

describe("file.modify", () => {
	it("names a write's file by absolute path, in the call's case", () => {
		expect(pendingToolProfile(new WriteTool(session()), { path: "MixedCase/New.Md", content: "x" })).toEqual({
			name: "file.modify",
			input: { operations: [{ kind: "write", path: inCwd("MixedCase", "New.Md") }] },
		});
	});

	const patch = (...sections: string[]) => ({ input: ["*** Begin Patch", ...sections, "*** End Patch"].join("\n") });

	it("lists each file an edit creates, changes or deletes", () => {
		const edit = new EditTool(session(), "apply_patch");
		expect(
			pendingToolProfile(
				edit,
				patch(
					"*** Add File: MixedCase/Added.ts",
					"+export {};",
					"*** Update File: MixedCase/Notes.TXT",
					"@@",
					"-hello",
					"+hi",
					"*** Delete File: Old.txt",
				),
			),
		).toEqual({
			name: "file.modify",
			input: {
				operations: [
					{ kind: "delete", path: inCwd("Old.txt") },
					{ kind: "write", path: inCwd("MixedCase", "Added.ts") },
					{ kind: "edit", path: inCwd("MixedCase", "Notes.TXT") },
				],
			},
		});
	});

	it("reports a plain move as a move, and a move that also changes content as an edit then the move", () => {
		const edit = new EditTool(session(), "apply_patch");
		const move = { kind: "move" as const, from: inCwd("MixedCase", "Notes.TXT"), to: inCwd("Moved.TXT") };
		expect(pendingToolProfile(edit, patch("*** Update File: MixedCase/Notes.TXT", "*** Move to: Moved.TXT"))).toEqual(
			{ name: "file.modify", input: { operations: [move] } },
		);
		expect(
			pendingToolProfile(
				edit,
				patch("*** Update File: MixedCase/Notes.TXT", "*** Move to: Moved.TXT", "@@", "-hello"),
			),
		).toEqual({
			name: "file.modify",
			input: { operations: [{ kind: "edit", path: inCwd("MixedCase", "Notes.TXT") }, move] },
		});
		// The patch edit form says the same through a rename with a diff.
		const patchMode = new EditTool(session(), "patch");
		expect(
			pendingToolProfile(patchMode, {
				path: "MixedCase/Notes.TXT",
				edits: [{ rename: "Moved.TXT", diff: "@@\n-hello\n+hi" }],
			}),
		).toEqual({
			name: "file.modify",
			input: { operations: [{ kind: "edit", path: inCwd("MixedCase", "Notes.TXT") }, move] },
		});
		expect(pendingToolProfile(patchMode, { path: "MixedCase/Notes.TXT", edits: [{ rename: "Moved.TXT" }] })).toEqual({
			name: "file.modify",
			input: { operations: [move] },
		});
	});
});

describe("other profiles", () => {
	it("names a bash command line as shell and a web search as web.search", () => {
		expect(pendingToolProfile(new BashTool(session()), { command: "bun test" })).toEqual({
			name: "shell",
			input: { command: "bun test" },
		});
		expect(pendingToolProfile(new WebSearchTool(session()), { query: "agent plugins" })).toEqual({
			name: "web.search",
			input: { queries: ["agent plugins"] },
		});
	});

	it("names an MCP call's tools/call request through the bridge a session registers it with", () => {
		const connection = {
			name: "issues",
			transport: { request: async () => ({ content: [] }), close: async () => {} },
		} as unknown as MCPServerConnection;
		const mcp = new MCPTool(connection, {
			name: "list_issues",
			inputSchema: { type: "object", properties: { state: { type: "string" } } },
		});
		const adapter = wrapRegisteredTool(
			{ definition: customToolToDefinition(mcp), extensionPath: "<sdk>" } as RegisteredTool,
			{ createContext: () => ({}), getNativeDelegationGuidance: () => "" } as unknown as ExtensionRunner,
		);
		expect(pendingToolProfile(adapter, { state: "open" })).toEqual({
			name: "mcp",
			input: { name: "list_issues", arguments: { state: "open" } },
		});
	});
});
