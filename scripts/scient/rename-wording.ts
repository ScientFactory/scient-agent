#!/usr/bin/env bun
/**
 * Makes the agent call itself Scient Agent wherever a person or a model reads
 * its words: messages, help and command descriptions, sign-in instructions,
 * prompts, and the documentation built into the executable.
 *
 * - "Oh My Pi" and "OMP", used as the product's name, become "Scient Agent".
 * - `omp`, used as the command, becomes `scient-agent`; used as the product's
 *   name in a sentence, it becomes "Scient Agent".
 *
 * Only text is changed. In source files that means string literals, the
 * literal parts of template strings and regular expression literals
 * (`lib/text-spans.ts`); identifiers, comments, environment variables, the
 * `omp://` scheme, `.omp-plugin`, package names and anything else written
 * `omp.`, `omp-`, `omp_` or `omp/` are left alone. So is `omp` where it is a
 * value rather than a word of a sentence (`isValueUse`), and a string that is
 * exactly `omp`, except for the few listed in `LABELS`: the names a person sees
 * on a window, a notification or a system dialog.
 *
 * Tests are rewritten with the sources they check, so an expectation changes
 * together with the message it expects.
 *
 * The result is committed as its own generated commit. After taking a newer
 * upstream release, drop that commit and run this again instead of resolving
 * its conflicts by hand.
 *
 *   bun scripts/scient/rename-wording.ts          rewrite the tree
 *   bun scripts/scient/rename-wording.ts --check  fail when the tree is not rewritten
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "@babel/parser";
import { $ } from "bun";
import { formatTools } from "./lib/format";
import { type TextSpan, textSpans } from "./lib/text-spans";

const PRODUCT = "Scient Agent";
const COMMAND = "scient-agent";

const repoRoot = path.resolve(import.meta.dir, "..", "..");

/** Sources and tests: only their text is rewritten. `.txt` copies are files the executable embeds. */
const CODE = /\.(?:ts|tsx|js|jsx|mjs|cjs|json|kdl)$|\.(?:js|json)\.txt$/;
/** Prompts and built-in documentation: the whole file is text. */
const PROSE = /\.(?:md|html)$|\.html\.txt$/;

/**
 * Places where `omp` is not the agent's own words: tests that hand a generator
 * the command name `omp`, a schema library whose tests happen to use the word,
 * and benchmark tooling, where `omp` is the name of an agent to run.
 */
const SAMPLE_DATA = [
	"packages/coding-agent/test/cli/completions.test.ts",
	// Oh My Pi's updater and build service, which Scient Agent never runs; their
	// tests describe Oh My Pi's installs. The identity generator renames what
	// the renamed executable makes them compare.
	"packages/coding-agent/test/update-cli.test.ts",
	"packages/coding-agent/test/cli/build-service.test.ts",
	// Search queries that happen to contain the word.
	"packages/coding-agent/test/web/x-reader.test.ts",
	"packages/utils/test/cli-help.test.ts",
	"packages/omptype/",
	"packages/metaharness/",
	"packages/typescript-edit-benchmark/",
];

/** Scient's own code and tests: anything under a `scient/` folder. */
const SCIENT_OWN = /(?:^|\/)scient\//;

/** The browser extension's sources; the executable embeds a built copy of them. */
const EXTENSION = "packages/browser-relay/extension/";

/** What a path must be under, and what it must not be, to be rewritten. */
function inScope(file: string): boolean {
	// Scient's own files say what they mean, Oh My Pi included; a generator rewrites Oh My Pi's.
	if (SCIENT_OWN.test(file)) return false;
	if (SAMPLE_DATA.some(sample => (sample.endsWith("/") ? file.startsWith(sample) : file === sample))) return false;
	if (path.basename(file).startsWith("CHANGELOG")) return false;
	// Recorded data (model output, captured sessions) is not the agent's wording.
	if (file.includes("/test/fixtures/")) return false;
	if (/(?:^|\/)(?:README|DEVELOPMENT|LICENSE|NOTICE)[^/]*$/.test(file)) return false;
	if (/(?:^|\/)package\.json$|(?:^|\/)tsconfig[^/]*\.json$/.test(file)) return false;
	if (file.startsWith("docs/")) return PROSE.test(file);
	if (!file.startsWith("packages/")) return false;
	if (file.startsWith(EXTENSION)) return CODE.test(file) || PROSE.test(file);
	// What ships or is tested with it. Build scripts and benchmarks are tooling.
	if (!/^packages\/[^/]+\/(?:src|test|native|examples)\//.test(file)) return false;
	return CODE.test(file) || PROSE.test(file);
}

/** The agent's subcommands: `omp <one of these>` is the command, not the name. */
const SUBCOMMANDS = new Set(
	fs
		.readdirSync(path.join(repoRoot, "packages", "coding-agent", "src", "commands"))
		.filter(entry => entry.endsWith(".ts"))
		.map(entry => entry.slice(0, -3)),
);

/**
 * `omp` as a word of its own. Not part of a path, a URL scheme, a package, a
 * dotted or hyphenated name, an environment variable, or an identifier. In a
 * regular expression the separator after it can be escaped (`omp\/task`).
 */
const LOWERCASE = /(?<![A-Za-z0-9_./@:$=-])omp(?![A-Za-z0-9_/:-]|\.[A-Za-z0-9]|\\[/.:-])/g;
/**
 * `OMP` as a word of its own: not `OMP_X`, not a protocol name such as
 * `OMP.claimTarget`, and not a header such as `OMP-Auth-Broker-Capabilities`.
 */
const UPPERCASE = /\bOMP\b(?!_)(?!\.[A-Za-z])(?!-[A-Za-z]+-)/g;

/**
 * Words after which `omp` is the product in a sentence even when a subcommand's
 * name follows: "before omp read them", "another omp stream process".
 */
const NAME_AFTER = /\b(?:a|an|another|the|this|that|each|every|any|its|their|your|before|after|when|while|if)\s+$/i;

/**
 * Whether `omp` at this place is a value that keeps its spelling: the `omp` key
 * of a plugin's `package.json`, a quoted default, a header's value.
 */
function isValueUse(text: string, start: number, end: number): boolean {
	const before = text.slice(0, start);
	const after = text.slice(end);
	const opener = before.at(-1);
	const closer = after[0];
	if (opener === '"' && closer === '"') return true;
	// 'omp' after code or a keyword (`DEFAULT 'omp'`, `$which('omp')`), not after a word of a sentence.
	if (opener === "'" && closer === "'") return !/[a-z,] '$/.test(before);
	if (opener === "`" && closer === "`") {
		// The manifest key: "`omp`/`pi`", "an `omp` field", "package.json `omp`".
		if (/^`(?:\/`pi|\s+(?:field|key|manifest|object|takes precedence over `pi`))/.test(after)) return true;
		if (/package\.json\s+`$/.test(before)) return true;
	}
	// A header's value: `X-OpenRouter-Title: omp`.
	return /\b[A-Z][A-Za-z]*(?:-[A-Za-z]+)+: $/.test(before);
}

/**
 * A line one of the agent's processes prints for another to match: "omp lsp mux
 * listening on ...". The pattern that matches it is saved with the process's
 * record, so a later build must still print what an earlier build waits for.
 */
const BANNER = /^omp (?:(?!is )[a-z-]+ ){1,3}(?:listening on|serving) /;
/** A regular expression that matches those lines keeps their spelling too. */
const BANNER_PATTERN = /^\^?omp\b.*(?:listening on|serving)/;

/** Whether `omp` at this place is the command rather than the product's name. */
function isCommandUse(text: string, start: number, end: number): boolean {
	const before = text.slice(0, start);
	const after = text.slice(end);
	// Inside a code span of the text: `omp ...`. In a template string the
	// backticks are escaped, which changes nothing here.
	const ticks = before.match(/`/g)?.length ?? 0;
	if (ticks % 2 === 1) return true;
	// A flag, a slash command, or an argument placeholder follows.
	if (/^\s+(?:--?[A-Za-z]|\/[a-z]|[[<])/.test(after)) return true;
	const next = /^\s+([a-z][a-z-]*)/.exec(after)?.[1];
	return next !== undefined && SUBCOMMANDS.has(next) && !NAME_AFTER.test(before);
}

/**
 * Rewrites one run of text. `allowLowercase` is off for a string that is a
 * value; `asCommand` is on where the text is a process name, which reads like
 * the command line that started it.
 */
function rewrite(text: string, allowLowercase: boolean, asCommand = false): string {
	let next = text.replaceAll("Oh My Pi", PRODUCT);
	next = next.replace(/\b([Aa])n (OMP)\b(?!_)(?!\.[A-Za-z])(?!-[A-Za-z]+-)/g, `$1 ${PRODUCT}`);
	next = next.replace(UPPERCASE, PRODUCT);
	if (!allowLowercase) return next;
	return next.replace(LOWERCASE, (match, offset: number, whole: string) => {
		const end = offset + match.length;
		if (isValueUse(whole, offset, end)) return match;
		return asCommand || isCommandUse(whole, offset, end) ? COMMAND : PRODUCT;
	});
}

/** "an Scient Agent" after a rewrite of "an omp ...", and "the omp agent". */
function fixArticles(text: string): string {
	return text
		.replace(/\b(?:Scient Agent|scient-agent) agent\b(?!s)/g, PRODUCT)
		.replace(/\b([Aa])n ([`"'*]{0,2})(Scient Agent|scient-agent)\b/g, "$1 $2$3");
}

/** The anchor a Markdown renderer gives a heading. */
function headingAnchor(line: string): string {
	return line
		.replace(/^#{1,6}\s+/, "")
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N} _-]/gu, "")
		.replaceAll(" ", "-");
}

/** Anchors that changed because their heading was rewritten: old anchor to new. */
function renamedAnchors(before: string, after: string): Map<string, string> {
	const renamed = new Map<string, string>();
	const oldLines = before.split("\n");
	const newLines = after.split("\n");
	// The rewrite never adds or removes a line of prose.
	if (oldLines.length !== newLines.length) return renamed;
	for (let index = 0; index < oldLines.length; index += 1) {
		if (!/^#{1,6}\s/.test(oldLines[index]) || oldLines[index] === newLines[index]) continue;
		const from = headingAnchor(oldLines[index]);
		const to = headingAnchor(newLines[index]);
		if (from !== to) renamed.set(from, to);
	}
	return renamed;
}

/** Points the links of one Markdown file at the anchors that were renamed, in it or in the file a link names. */
function followAnchors(file: string, text: string, anchors: ReadonlyMap<string, ReadonlyMap<string, string>>): string {
	return text.replace(/\]\(([^)#\s]*)#([^)\s]+)\)/g, (link, target: string, anchor: string) => {
		const targetFile = target === "" ? file : path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
		const renamed = anchors.get(targetFile)?.get(anchor);
		return renamed === undefined ? link : `](${target}#${renamed})`;
	});
}

/**
 * Sentences that stay as upstream wrote them: one about something that runs a
 * stock `omp` (RoboOMP, upstream's issue bot, whose image carries its own
 * `omp`), one that names a stored field called `omp`, and one that a session
 * stores and later matches exactly: the record of a turn whose process died,
 * which restore looks for in sessions either agent wrote.
 */
const KEPT: Record<string, string[]> = {
	"packages/coding-agent/src/session/exit-diagnostics.ts": ["Previous OMP process exited before completing the turn."],
	"packages/coding-agent/test/agent-session-model-persistence.test.ts": [
		"Previous OMP process exited before completing the turn.",
	],
	"packages/coding-agent/src/session/session-transfer.ts": ["needs string id, cwd, and omp"],
	// A URL scheme in a test of how schemes are read: its case is the point, not the name.
};

/** Applies `rewriteText` to `text` around the sentences `KEPT` lists for its file. */
function aroundKept(file: string, text: string, rewriteText: (text: string) => string): string {
	const kept = KEPT[file] ?? [];
	let result = text;
	kept.forEach((sentence, index) => {
		result = result.replaceAll(sentence, `\u0000${index}\u0000`);
	});
	result = rewriteText(result);
	kept.forEach((sentence, index) => {
		result = result.replaceAll(`\u0000${index}\u0000`, sentence);
	});
	return result;
}

/**
 * The sentences `kept` lists that are no longer where it says, each with its
 * file: a file that moved or went away, or a sentence that changed. Checked for
 * every entry before anything is written, so a kept sentence cannot lose its
 * protection by moving out of the files this script rewrites.
 */
export function missingKept(
	read: (file: string) => string | undefined,
	kept: Record<string, readonly string[]> = KEPT,
): string[] {
	const missing: string[] = [];
	for (const [file, sentences] of Object.entries(kept)) {
		const source = read(file);
		for (const sentence of sentences) {
			if (source === undefined) missing.push(`${file} (no such file): ${sentence}`);
			else if (!source.includes(sentence)) missing.push(`${file}: ${sentence}`);
		}
	}
	return missing;
}

/** Rewrites a whole file of prose. */
function rewriteProse(file: string, source: string): string {
	return aroundKept(file, source, text => fixArticles(rewrite(text, true)));
}

interface Edit {
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

/**
 * The text of a file that holds JSX, from a parser: string literals (attribute
 * values among them), template string parts, regular expression literals, and
 * the text written between tags. The lexer does not know JSX, where `</b>` is
 * not a division and an apostrophe is not a quote, so it is not used here.
 */
function jsxFileSpans(file: string, source: string): TextSpan[] {
	let program: unknown;
	try {
		program = parse(source, { sourceType: "module", plugins: ["typescript", "jsx"] }).program;
	} catch (error) {
		throw new Error(`${file} cannot be parsed, so its wording cannot be rewritten: ${String(error)}`);
	}
	const spans: TextSpan[] = [];
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (typeof node !== "object" || node === null) return;
		const { type, start, end } = node as { type?: unknown; start?: unknown; end?: unknown };
		if (typeof type === "string" && typeof start === "number" && typeof end === "number") {
			if (type === "JSXText" || type === "TemplateElement") {
				spans.push({ start, end, kind: type === "JSXText" ? "jsx" : "template" });
				return;
			}
			if (type === "StringLiteral" || type === "DirectiveLiteral") {
				spans.push({ start: start + 1, end: end - 1, kind: "string" });
				return;
			}
			if (type === "RegExpLiteral") {
				spans.push({ start: start + 1, end: source.lastIndexOf("/", end - 1), kind: "regex" });
				return;
			}
		}
		for (const key in node) {
			if (key !== "loc" && key !== "leadingComments" && key !== "trailingComments" && key !== "innerComments") {
				visit((node as Record<string, unknown>)[key]);
			}
		}
	};
	visit(program);
	return spans;
}

function rewriteCode(file: string, source: string): string {
	const spans = /\.[jt]sx$/.test(file) ? jsxFileSpans(file, source) : textSpans(source);
	const edits: Edit[] = [];
	for (const span of spans) {
		if (span.kind === "comment") continue;
		const text = source.slice(span.start, span.end);
		if (!/omp|OMP|Oh My Pi/.test(text) || BANNER.test(text)) continue;
		if (span.kind === "regex" && BANNER_PATTERN.test(text)) continue;
		const names = /\bsetProcessName\(\s*.$/.test(source.slice(Math.max(0, span.start - 32), span.start));
		// A string with no space in it is a value (an id, a key, a name on the wire).
		const rewritten = aroundKept(file, text, kept =>
			fixArticles(rewrite(kept, /\s/.test(kept) || span.kind === "jsx", names)),
		);
		if (rewritten !== text) edits.push({ start: span.start, end: span.end, text: rewritten });
	}
	edits.sort((left, right) => left.start - right.start);
	let result = "";
	let cursor = 0;
	for (const edit of edits) {
		result += source.slice(cursor, edit.start) + edit.text;
		cursor = edit.end;
	}
	return result + source.slice(cursor);
}

type WordingPair = [from: string, to: string];

const OPENER: WordingPair = [
	`You are ${PRODUCT}'s trusted coding assistant.`,
	"You are Scient Agent, a general-purpose assistant with particular strengths in coding, software development, and scientific research.",
];
const DEFAULT_READER: WordingPair = [
	"- Assume technical reader; don't narrate obvious steps or over-explain basics.",
	"- Match the reader's expertise; explain unfamiliar concepts when needed.",
];
const FRIENDLY_READER: WordingPair = [
	"- MUST assume reader technical; warmth NEVER means dumbing down.",
	"- Match the reader's expertise; warmth NEVER means sacrificing precision.",
];
const CFG_SETTINGS: WordingPair = [`cfg://: ${COMMAND} settings;`, "cfg://: agent settings;"];
const BROWSER_PROFILE: WordingPair = [`uses ${PRODUCT} profile`, "uses the agent's profile"];
const BROWSER_OWN: WordingPair = [`${PRODUCT}'s own`, "the agent's own"];
const BROWSER_RELAY_TABS: WordingPair = ["omp-opened relay tabs", "relay tabs the agent opened"];

/**
 * Words the rules above cannot reach or would get wrong: a string that is only
 * `omp` (a window title, a notification's sender), messages in the native code,
 * a few phrases in prompts, and the Python client's README. Each is an exact
 * replacement, applied after the rules, on lines that are not comments. A listed
 * text that is no longer there means upstream moved it: look again, then fix
 * the list.
 *
 * Not listed, on purpose: what the agent calls itself to another program or
 * service (`originator`, `User-Agent`, the terminal handshake, Warp's agent
 * name), ids of built-in images and icons, and names of stored things.
 */
const LABELS: Record<string, [...WordingPair, match?: "line"][]> = {
	"packages/coding-agent/test/system-prompt-personality.test.ts": [
		["Evidence-first terse engineer", "Evidence-first, clear and concise"],
	],
	// The test finds the general slot by the line before it, which the assistant guidance replaces.
	"packages/coding-agent/test/system-prompt-template.test.ts": [
		['"- **Single-pass edits.**"', '"- Start with the files, symbols or evidence the request points to."'],
	],
	// Chrome shows the extension by these: two products' extensions side by side must differ.
	"packages/browser-relay/extension/manifest.json": [
		['"name": "omp"', `"name": "${PRODUCT}"`],
		['"default_title": "omp"', `"default_title": "${PRODUCT}"`],
	],
	// Chrome reads these labels aloud. The panel uses the product name for untitled sessions.
	"packages/browser-relay/extension/overlay/presence.ts": [
		['setAttribute("aria-label", "omp")', `setAttribute("aria-label", "${PRODUCT}")`],
	],
	"packages/browser-relay/extension/panel/app.tsx": [['|| "omp";', `|| "${PRODUCT}";`]],
	"packages/browser-relay/extension/panel/sessions/collab.ts": [['|| "omp";', `|| "${PRODUCT}";`]],
	"packages/browser-relay/extension/panel/sessions/rpc.ts": [['"omp"', `"${PRODUCT}"`, "line"]],
	// An escaped newline hides this word from the rules; the test's other strings are rewritten.
	"packages/ai/test/cursor-system-prompt-history.test.ts": [
		["<rules>\\nomp base prompt", `<rules>\\n${PRODUCT} base prompt`],
	],
	"packages/coding-agent/src/tools/ask.ts": [['title: "omp"', `title: "${PRODUCT}"`]],
	"packages/coding-agent/src/modes/controllers/event-controller.ts": [
		['sessionName || "omp"', `sessionName || "${PRODUCT}"`],
	],
	"packages/coding-agent/src/utils/title-generator.ts": [
		['NATIVE_TERMINAL_TITLE = "omp"', `NATIVE_TERMINAL_TITLE = "${PRODUCT}"`],
	],
	"packages/coding-agent/test/title-generator.test.ts": [
		['emittedTitles().at(-1)).toBe("omp")', `emittedTitles().at(-1)).toBe("${PRODUCT}")`],
	],
	"packages/coding-agent/src/modes/acp/acp-agent.ts": [['title: "omp"', `title: "${PRODUCT}"`]],
	"packages/coding-agent/test/acp-initialize-conformance.test.ts": [['title: "omp"', `title: "${PRODUCT}"`]],
	"packages/coding-agent/src/dap/session.ts": [['clientName: "omp"', `clientName: "${PRODUCT}"`]],
	// Sample data otherwise, but this test expects the updater's own refusal.
	"packages/coding-agent/test/update-cli.test.ts": [
		["does not report an OMP version when run", `does not report a ${PRODUCT} version when run`],
	],
	"packages/coding-agent/src/ui/overlays/composer-shape-preview.tsx": [
		['PREVIEW_TITLE = "omp"', `PREVIEW_TITLE = "${PRODUCT}"`],
	],
	"packages/coding-agent/test/setup-wizard.test.ts": [["\\bomp\\b", `\\b${PRODUCT}\\b`]],
	"packages/tui/src/driver/mux/notify.ts": [['DEFAULT_TITLE = "omp"', `DEFAULT_TITLE = "${PRODUCT}"`]],
	"packages/tui/src/driver/notify.ts": [['OSC99_APP_NAME = "omp"', `OSC99_APP_NAME = "${PRODUCT}"`]],
	"packages/tui/test/driver-session/notify.test.ts": [
		// The sender's name, base64-encoded as the terminal protocol carries it.
		["f=b21w", `f=${Buffer.from(PRODUCT).toString("base64")}`],
		['["omp", "-x session"]', `["${PRODUCT}", "-x session"]`],
	],
	// The stats dashboard's page title, written by its build script.
	"packages/stats/build.ts": [["<title>omp stats</title>", `<title>${PRODUCT} stats</title>`]],
	"crates/natives/src/power.rs": [['"omp agent session"', `"${PRODUCT} session"`]],
	"crates/natives/src/desktop/win32/window.rs": [["run omp at the same", `run ${COMMAND} at the same`]],
	// "Oh My Pi is handling ..." in these two files is about the other product, and stays.
	"crates/natives/src/oauth_callback/darwin.rs": [
		["omp application", `${PRODUCT} application`],
		["omp callback", `${PRODUCT} callback`],
		// The callback application's name in its Info.plist, which the Dock and Finder show.
		["<string>omp OAuth Callback</string>", `<string>${PRODUCT} OAuth Callback</string>`],
	],
	"crates/natives/src/oauth_callback/linux.rs": [["Name=omp OAuth Callback", `Name=${PRODUCT} OAuth Callback`]],
	"crates/natives/src/applefm/mod.rs": [["This omp build", `This ${PRODUCT} build`]],
	"crates/voice/src/device/linux.rs": [['c"omp"', `c"${COMMAND}"`]],
	// Prompts, where things are the agent's rather than the product's.
	"packages/coding-agent/src/prompts/internal-urls/cfg.md": [CFG_SETTINGS],
	"packages/coding-agent/src/prompts/tools/browser.md": [BROWSER_PROFILE, BROWSER_OWN, BROWSER_RELAY_TABS],
	// The Python client's README, which names the command the client starts.
	"sdk/python/omp-rpc/README.md": [["omp --mode rpc", `${COMMAND} --mode rpc`]],
};

/** Exact research-audience anchors. */
const RESEARCH_WORDING = [
	{
		file: "packages/coding-agent/src/prompts/system/system-prompt.md",
		from: OPENER[0],
		to: OPENER[1],
	},
	{
		file: "packages/coding-agent/src/prompts/system/personalities/default.md",
		from: DEFAULT_READER[0],
		to: DEFAULT_READER[1],
	},
	{
		file: "packages/coding-agent/src/prompts/system/personalities/friendly.md",
		from: FRIENDLY_READER[0],
		to: FRIENDLY_READER[1],
	},
	{
		file: "packages/coding-agent/src/prompts/system/personalities/pragmatic.md",
		from: "- Concise, respectful, task-focused; MUST assume a technical reader.",
		to: "- Concise, respectful, task-focused; match the reader's expertise.",
	},
];

/** Validate every named file before returning any writes; generic product naming runs first. */
export function researchWording(read: (file: string) => string | undefined): Map<string, string> {
	const results = new Map<string, string>();
	for (const { file, from, to } of RESEARCH_WORDING) {
		const source = read(file);
		if (source === undefined) throw new Error(`${file} (no such file): ${from}`);
		const text = rewriteProse(file, source);
		const count = text.split(from).length - 1 + text.split(to).length - 1;
		if (count !== 1) {
			throw new Error(
				`${file}: expected exactly one source or replaced sentence (${count} found): ${from} => ${to}`,
			);
		}
		results.set(file, text.replace(from, to));
	}
	return results;
}

const isCommentLine = (line: string): boolean => /^\s*(?:\/\/|\/\*|\*)/.test(line);

/** Applies a file's listed labels. `missing` collects the ones found in neither form. */
export function applyLabels(file: string, source: string, missing: string[]): string {
	const lines = source.split("\n");
	for (const [from, to, match] of LABELS[file] ?? []) {
		let seen = false;
		for (let index = 0; index < lines.length; index += 1) {
			const line = lines[index];
			if (isCommentLine(line)) continue;
			if (match === "line" && line.trim() !== from && line.trim() !== to) continue;
			if (line.includes(from)) {
				lines[index] = line.replaceAll(from, to);
				seen = true;
			} else if (line.includes(to)) {
				seen = true;
			}
		}
		if (!seen) missing.push(`${file}: ${from}`);
	}
	return lines.join("\n");
}

/** Replay exact, whole-line replacements. Reject missing or ambiguous anchors before writing anything. */
export function assistantWording(source: string, read: (file: string) => string | undefined): Map<string, string> {
	const result = new Map<string, string>();
	const sections = source.replaceAll("\r\n", "\n").trim().split(/^## /m);
	if (sections.shift() !== "" || !sections.length) throw new Error("Expected prompt sections starting with ##");
	for (const section of sections) {
		const [name, ...blocks] = section.trim().split("\n\n");
		const file = `packages/coding-agent/src/prompts/${name}`;
		let text = read(file);
		if (
			!/^system\/(?:personalities\/)?[a-z-]+\.md$/.test(name) ||
			text === undefined ||
			!blocks.length ||
			result.has(file)
		)
			throw new Error(`Invalid prompt section: ${file}`);
		for (const block of blocks) {
			const match = /^~~~diff\n((?:-[^\n]*\n)+)((?:\+[^\n]*\n)+)~~~$/.exec(block);
			if (!match) throw new Error(`Malformed wording in ${file}: ${block}`);
			const from = "\n" + match[1].replace(/^-/gm, "");
			const to = "\n" + match[2].replace(/^\+/gm, "");
			const padded = "\n" + text.replaceAll("\r\n", "\n") + "\n";
			const matches = [from, to].filter(value => padded.includes(value));
			if (matches.length !== 1 || padded.indexOf(matches[0]) !== padded.lastIndexOf(matches[0])) {
				throw new Error(`${file}: review changed or ambiguous OMP guidance:${from}`);
			}
			text = padded.replace(from, () => to).slice(1, -1);
		}
		result.set(file, text);
	}
	return result;
}

const COMPAT_RULES_JSON = "packages/catalog/src/compat/rules.json";

/**
 * Recompute `rules.json`'s content hash after wording rewrites, matching
 * `packages/catalog/scripts/compat-compiler/index.ts` without loading native modules.
 */
function rehashCompatRules(source: string): string {
	const parsed = JSON.parse(source) as Record<string, unknown>;
	if (typeof parsed.hash !== "string") return source;
	const { hash: _oldHash, priceChanges, ...policy } = parsed;
	const nextHash = Bun.hash(JSON.stringify(policy)).toString(36);
	return JSON.stringify({ ...policy, hash: nextHash, priceChanges });
}

/**
 * The export viewer is built from the rewritten text, and viewer.generated.json
 * pins its checksum, so the wording's commit carries the viewer's new pin.
 */
async function checkedExportViewer(check = true): Promise<void> {
	const { buildExportViewer } = await import("../../packages/collab-web/scripts/build-export-viewer");
	await buildExportViewer({ check });
}

if (import.meta.main) {
	const check = process.argv.includes("--check");
	const read = (file: string): string | undefined => {
		const absolute = path.join(repoRoot, file);
		return fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : undefined;
	};
	const keptMissing = missingKept(read);
	if (keptMissing.length > 0) {
		console.error(`Kept sentences that are no longer where KEPT says:\n  ${keptMissing.join("\n  ")}`);
		process.exit(1);
	}

	const files = (await $`git -C ${repoRoot} ls-files -z -- packages docs`.quiet().text()).split("\0").filter(inScope);
	/** Every file's text before and after, so links can follow headings that another file renamed. */
	const results = new Map<string, { source: string; next: string }>();
	const anchors = new Map<string, Map<string, string>>();
	for (const file of files) {
		const source = read(file) ?? "";
		let next = source;
		if (/omp|OMP|Oh My Pi/.test(source)) {
			next = PROSE.test(file) ? rewriteProse(file, source) : rewriteCode(file, source);
		}
		results.set(file, { source, next });
		if (file.endsWith(".md") && next !== source) anchors.set(file, renamedAnchors(source, next));
	}
	for (const [file, result] of results) {
		if (file.endsWith(".md")) result.next = followAnchors(file, result.next, anchors);
	}

	// Labels apply after the rules, to files in scope or not.
	const missing: string[] = [];
	for (const file of Object.keys(LABELS)) {
		const result = results.get(file);
		const source = result?.source ?? read(file);
		if (source === undefined) {
			missing.push(`${file} (no such file)`);
			continue;
		}
		const next = applyLabels(file, result?.next ?? source, missing);
		results.set(file, { source, next });
	}
	if (missing.length > 0) {
		console.error(`Listed texts that are no longer in the source:\n  ${missing.join("\n  ")}`);
		process.exit(1);
	}

	// Validate all research anchors before the first file is written, even if a file moved out of scope.
	for (const [file, next] of researchWording(file => results.get(file)?.next ?? read(file))) {
		results.set(file, { source: results.get(file)?.source ?? read(file)!, next });
	}
	const compatRules = results.get(COMPAT_RULES_JSON);
	if (compatRules) compatRules.next = rehashCompatRules(compatRules.next);

	const guidance = fs.readFileSync(path.join(import.meta.dir, "assistant-guidance.md"), "utf8");
	for (const [file, next] of assistantWording(guidance, file => results.get(file)?.next ?? read(file))) {
		results.set(file, { source: results.get(file)?.source ?? read(file)!, next });
	}
	const changedFiles = [...results].filter(([, result]) => result.next !== result.source).map(([file]) => file);
	if (check) {
		if (changedFiles.length > 0) {
			console.error(
				`${changedFiles.length} files need updated Scient wording:\n  ${changedFiles.slice(0, 40).join("\n  ")}`,
			);
			process.exit(1);
		}
		await checkedExportViewer();
		console.log("The agent's wording names Scient Agent.");
	} else {
		for (const file of changedFiles) await Bun.write(path.join(repoRoot, file), results.get(file)!.next);
		// Longer and shorter strings can change how a line wraps.
		if (changedFiles.length > 0) await formatTools(repoRoot);
		// Only the files touched: the whole workspace is not this script's to format.
		const native = changedFiles.filter(file => file.endsWith(".rs"));
		if (native.length > 0) await $`rustfmt ${native}`.cwd(repoRoot).quiet();
		await checkedExportViewer(false);
		console.log(`Rewrote the wording in ${changedFiles.length} files.`);
	}
}
