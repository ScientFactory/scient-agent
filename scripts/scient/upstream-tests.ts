#!/usr/bin/env bun
/**
 * Runs one of Oh My Pi's CI test buckets with upstream's runner, unchanged
 * (`scripts/ci-test-ts.ts <mode>`), and lets it fail only for a reason that is
 * Scient's to fix.
 *
 * When no `KNOWN_FAILURES` entry matches the exact Oh My Pi commit in
 * `scient.json` and no unexpired `ci-quarantine.json` row is active (or on a
 * release run, which takes no quarantine), this wrapper invokes upstream's
 * quiet mode (`--only-failures` by default) and propagates its exit code
 * directly so 39k+ passing lines never flood CI logs.
 *
 * When at least one known failure or unexpired quarantine row is active, it
 * passes `--full` so Bun's own counts can be reconciled against every named
 * failure; any unlisted test, crashed/killed chunk, error outside any test, or
 * incomplete report still fails the run.
 *
 *   bun scripts/scient/upstream-tests.ts <mode>
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** A test that fails on untouched Oh My Pi at `commit`, with the evidence. */
interface KnownFailure {
	commit: string;
	/** `<package>/<test file> > <describe> > <test>`. */
	test: string;
	evidence: string;
}

// Active entries apply only to the exact Oh My Pi commit in `scient.json` and lapse at the next alignment.
const KNOWN_FAILURES: KnownFailure[] = [
	{
		commit: "fc690c544c205744005b58e890d0592726500290",
		test: "packages/coding-agent/test/tools/browser-interactions.test.ts > browser interaction parity > refuses keys and drags aimed at a control a modal dialog covers, on puppeteer and Tern",
		evidence:
			'Untouched Oh My Pi v19.4.2 fails it on macOS arm64 every run, and Linux CI intermittently: tab.type("#date") reports that the date field did not take focus.',
	},
];

/**
 * A flaky test whose failure does not fail the run until `expires`, a week after `quarantined`. Only a failure whose
 * own output contains `signature` matches, so the same test failing another way still blocks.
 */
export interface QuarantineRow {
	id: string;
	/** `<package>/<test file> > <describe> > <test>`. */
	test: string;
	signature: string;
	owner: string;
	/** `YYYY-MM-DD`, UTC. */
	quarantined: string;
	/** `YYYY-MM-DD`, UTC; the row blocks again from the next day. */
	expires: string;
}

/** The rows in force and today's UTC date; a release run passes no rows. */
export interface Quarantine {
	rows: readonly QuarantineRow[];
	today: string;
}

/** A failure a quarantine row let through. */
export interface QuarantinedFailure {
	test: string;
	row: string;
	owner: string;
	expires: string;
}

/** Why a bucket's failure is or is not acceptable. */
export interface Judgement {
	/** Known failures that occurred; the run passes when `problems` is empty. */
	known: string[];
	quarantined: QuarantinedFailure[];
	problems: string[];
}

const NO_QUARANTINE: Quarantine = { rows: [], today: "" };

const DAY_MS = 86_400_000;

/** The UTC midnight a canonical `YYYY-MM-DD` names, or `undefined` for any other spelling. */
function utcDay(value: unknown): number | undefined {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
	const time = Date.parse(`${value}T00:00:00Z`);
	return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value ? undefined : time;
}

/** Whether a row can match at all: canonical dates, expiring no earlier than it started and within a week. */
export function rowIsValid(row: QuarantineRow): boolean {
	const start = utcDay(row.quarantined);
	const end = utcDay(row.expires);
	return (
		start !== undefined &&
		end !== undefined &&
		end >= start &&
		end - start <= 7 * DAY_MS &&
		typeof row.test === "string" &&
		typeof row.signature === "string" &&
		row.signature.trim().length > 0
	);
}

/**
 * Whether any known-failure or unexpired quarantine waiver can accept a failure
 * on this run. When false, every nonzero exit must fail, so the runner can stay
 * in upstream's quiet `--only-failures` mode without `--full` adjudication.
 */
export function hasActiveWaivers(known: ReadonlySet<string>, quarantine: Quarantine): boolean {
	if (known.size > 0) return true;
	if (utcDay(quarantine.today) === undefined) return false;
	return quarantine.rows.some(entry => rowIsValid(entry) && quarantine.today <= entry.expires);
}

const CHUNK_HEADER = /^==> \[\d+\/\d+\] (.+) \((?:ok|FAILED exit (\d+)), [\d.]+s\)$/;
const FAILED_FOOTER = /^(\d+) of \d+ test chunk\(s\) FAILED$/;

/**
 * Judges a failed `ci-test-ts.ts <mode> --full` run from its exit code and
 * output: a `==> [i/n] <label> (FAILED exit N, …)` block per failed chunk with
 * Bun's whole output, and a `N of M test chunk(s) FAILED` footer.
 */
export function judge(
	exitCode: number,
	output: string,
	known: ReadonlySet<string>,
	quarantine: Quarantine = NO_QUARANTINE,
): Judgement {
	const problems: string[] = [];
	const seen: string[] = [];
	const quarantined: QuarantinedFailure[] = [];
	if (exitCode !== 1) problems.push(`the runner exited ${exitCode}, not with failed tests`);
	const lines = output.split(/\r?\n/);
	const failed = Number(lines.map(line => FAILED_FOOTER.exec(line)?.[1]).find(Boolean) ?? 0);
	if (failed === 0) problems.push("the runner printed no failure summary");

	let chunks = 0;
	for (let start = 0; start < lines.length; start++) {
		const header = CHUNK_HEADER.exec(lines[start]);
		if (!header?.[2]) continue;
		chunks++;
		let end = start + 1;
		while (end < lines.length && !CHUNK_HEADER.test(lines[end]) && !FAILED_FOOTER.test(lines[end])) end++;
		const chunkLines = lines.slice(start + 1, end);
		problems.push(...judgeChunk(header[1], Number(header[2]), chunkLines, known, quarantine, seen, quarantined));
		start = end - 1;
	}
	if (chunks !== failed) problems.push(`the runner says ${failed} chunks failed; ${chunks} were reported`);
	return { known: seen, quarantined, problems };
}

/** The problems with one failed chunk, given Bun's whole output for it. */
function judgeChunk(
	label: string,
	exit: number,
	lines: string[],
	known: ReadonlySet<string>,
	quarantine: Quarantine,
	seen: string[],
	quarantined: QuarantinedFailure[],
): string[] {
	if (exit !== 1) return [`${label}: exited ${exit}, not with failed tests`];
	const problems: string[] = [];
	const pkg = label.split(" ")[0];
	const failures: Array<{ id: string; output: string }> = [];
	// Bun prints a failure's error before its `(fail)` line; these are the lines since the last test or file.
	let block: string[] = [];
	let file: string | undefined;
	let failCount: number | undefined;
	let finished = false;
	let recap = false;
	for (const raw of lines) {
		const line = raw.trim();
		if (line.startsWith("# Unhandled error")) problems.push(`${label}: an error outside any test`);
		const errors = line.length <= 32 ? /^(\d+) errors?$/.exec(line) : null;
		if (errors && errors[1] !== "0") problems.push(`${label}: Bun counted ${errors[1]} errors outside tests`);
		const fails = line.length <= 32 ? /^(\d+) fail$/.exec(line) : null;
		if (fails) failCount = Number(fails[1]);
		if (line.startsWith("Ran ") && /^Ran \d+ tests? across \d+ files?\./.test(line)) finished = true;
		// Bun lists the failures again at the end; they are counted where they happened.
		if (line.endsWith("failed:") && /^\d+ tests? failed:$/.test(line)) recap = true;
		const header = line.endsWith(":") ? /^(\S.*\.test\.[cm]?[jt]sx?):$/.exec(line) : null;
		if (header) file = header[1].replaceAll("\\", "/");
		const marker = line.startsWith("(fail) ") ? /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(line) : null;
		if (marker && !recap) {
			const id = file ? `${pkg}/${file} > ${marker[1]}` : `${pkg}: ${marker[1]}`;
			failures.push({ id, output: block.join("\n") });
		}
		if (header || marker || /^\((?:pass|skip|todo)\) /.test(line)) block = [];
		else block.push(raw);
	}
	if (!finished || failCount === undefined) problems.push(`${label}: Bun did not finish its report`);
	else if (failCount !== failures.length) {
		problems.push(`${label}: Bun counted ${failCount} failures and named ${failures.length}`);
	}
	if (failures.length === 0) problems.push(`${label}: failed without naming a test`);
	for (const { id, output } of failures) {
		if (known.has(id)) {
			seen.push(id);
			continue;
		}
		const row = quarantine.rows.find(
			entry =>
				rowIsValid(entry) &&
				entry.test === id &&
				output.includes(entry.signature) &&
				utcDay(quarantine.today) !== undefined &&
				quarantine.today <= entry.expires,
		);
		if (row) quarantined.push({ test: id, row: row.id, owner: row.owner, expires: row.expires });
		else problems.push(`failed: ${id}`);
	}
	return problems;
}

/** GitHub's log takes minutes over one line of several hundred KB. */
const MAX_LOG_LINE = 4_000;

/**
 * Writes the runner's output to the job log line by line and cuts the long ones:
 * Bun prints a table test's whole argument when its title formats it. Only the
 * log is cut; the judge reads the output in full.
 */
export class JobLog {
	#rest = "";

	constructor(private readonly write: (text: string) => void) {}

	push(text: string): void {
		const lines = (this.#rest + text).split("\n");
		this.#rest = lines.pop() ?? "";
		for (const line of lines) this.write(`${cutLine(line)}\n`);
	}

	end(): void {
		if (this.#rest) this.write(cutLine(this.#rest));
		this.#rest = "";
	}
}

function cutLine(line: string): string {
	const extra = line.length - MAX_LOG_LINE;
	return extra > 0 ? `${line.slice(0, MAX_LOG_LINE)}... (${extra} more characters)` : line;
}

if (import.meta.main) {
	const mode = process.argv[2];
	if (!mode) {
		console.error("Usage: bun scripts/scient/upstream-tests.ts <mode>");
		process.exit(2);
	}
	const repoRoot = path.resolve(import.meta.dir, "..", "..");
	const { upstream } = await Bun.file(path.join(repoRoot, "scient.json")).json();
	const known = new Set(KNOWN_FAILURES.filter(entry => entry.commit === upstream.commit).map(entry => entry.test));
	// A release ships only from a run without a quarantined failure.
	const release = process.env.RELEASE === "true";
	const register = await Bun.file(path.join(import.meta.dir, "ci-quarantine.json")).json();
	const quarantine: Quarantine = { rows: release ? [] : register.rows, today: new Date().toISOString().slice(0, 10) };

	// Without a waiver any failure fails the run, so upstream's quiet mode is enough.
	const strict = !hasActiveWaivers(known, quarantine);
	const runner = ["bun", "scripts/ci-test-ts.ts", mode, ...(strict ? [] : ["--full"])];
	const child = Bun.spawn(runner, { cwd: repoRoot, stdout: "pipe", stderr: "inherit" });
	let output = "";
	const decoder = new TextDecoder();
	const log = new JobLog(text => process.stdout.write(text));
	for await (const bytes of child.stdout) {
		const text = decoder.decode(bytes, { stream: true });
		output += text;
		log.push(text);
	}
	log.end();
	const exitCode = await child.exited;
	// The exit code is set, not passed to process.exit(), which would cut off output still on its way to a pipe.
	if (strict) {
		process.exitCode = exitCode;
	} else if (exitCode !== 0) {
		const { known: seen, quarantined, problems } = judge(exitCode, output, known, quarantine);
		for (const id of seen) console.log(`::warning::Fails on untouched Oh My Pi ${upstream.version} too: ${id}`);
		const notes = quarantined.map(
			entry => `Quarantined by \`${entry.row}\` (${entry.owner}, expires ${entry.expires}): ${entry.test}`,
		);
		for (const note of notes) console.log(`::warning::${note}`);
		if (notes.length > 0 && process.env.GITHUB_STEP_SUMMARY) {
			const lines = notes.map(note => `- ${note}`).join("\n");
			await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `### Quarantined failures (${mode})\n\n${lines}\n`);
		}
		if (release && problems.length > 0) console.log("::notice::A release run takes no quarantine rows.");
		for (const problem of problems) console.log(`::error::${problem}`);
		process.exitCode = problems.length > 0 ? 1 : 0;
	}
}
