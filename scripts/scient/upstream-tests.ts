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
 * In quiet mode a failed run gets one retry: each failed chunk runs its own
 * command again, every file included, so a file that broke without a named test
 * (an import error) fails the retry too. If they all pass, the run passes with a
 * warning and a job-summary entry naming the flaky files. A chunk that crashed,
 * timed out, names no file or ran outside a package folder, or a chunk that
 * fails again, fails the run as before. A run with a waiver in force is judged,
 * not retried.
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
const KNOWN_FAILURES: KnownFailure[] = [];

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

/** A failed chunk that can run again. */
export interface Retry {
	label: string;
	/** Repository-relative package directory the chunk ran in. */
	cwd: string;
	/** The chunk's own `bun test` argv, test files included, so a file that broke without a named test (an import error) fails the retry too. */
	argv: string[];
	/** The files with a failing test, relative to `cwd`, for the flaky report. */
	files: string[];
}

const FAILED_CHUNK = /^✗ (.+) \(exit (\d+)\)$/;
const FAILED_TEST = /^✗ (\S+\.test\.[cm]?[jt]sx?) > /;
const PASSED_CHUNKS = /^\d+ chunks passed$/;
const FAILED_COUNT = /^(\d+) failed$/;

/**
 * What to run again after a failed quiet run, from `ci-test-ts.ts`'s end-of-run report: `✗ <label> (exit N)`
 * immediately followed by the chunk's `$ <command>`, one `✗ <file> > <test>` per failing test, and the
 * summary footer (` N chunks passed` immediately followed by ` M failed`). Returns why nothing can be retried
 * when a failed chunk crashed, names no `bun test` command or test file, did not run in a package folder its
 * label names, or the report does not account for every failed chunk.
 */
export function retryPlan(output: string): { retries: Retry[] } | { problem: string } {
	const retries: Retry[] = [];
	let expected: number | undefined;
	let chunk: { label: string; argv: string[]; files: Set<string>; expectCommand: boolean } | undefined;
	let afterPassedSummary = false;
	const close = (): string | undefined => {
		if (!chunk) return undefined;
		const { label, argv, files } = chunk;
		chunk = undefined;
		if (argv[0] !== "bun" || argv[1] !== "test" || files.size === 0)
			return `${label}: the report names no command or failing test file`;
		const cwd = label.split(" ")[0];
		if (!cwd.startsWith("packages/")) return `${label}: the report does not say which folder it ran in`;
		retries.push({ label, cwd, argv, files: [...files] });
		return undefined;
	};
	for (const raw of output.split(/\r?\n/)) {
		const line = raw.trim();
		if (afterPassedSummary) {
			afterPassedSummary = false;
			const count = FAILED_COUNT.exec(line)?.[1];
			if (count !== undefined) {
				expected = Number(count);
				const problem = close();
				if (problem) return { problem };
				continue;
			}
		}
		if (chunk?.expectCommand) {
			chunk.expectCommand = false;
			if (line.startsWith("$ ")) {
				// The report quotes only arguments with unusual characters, and test files are never among them.
				chunk.argv = line.slice(2).split(" ");
				continue;
			}
		}
		const failedChunk = FAILED_CHUNK.exec(line);
		if (failedChunk) {
			const problem = close();
			if (problem) return { problem };
			if (failedChunk[2] !== "1")
				return { problem: `${failedChunk[1]}: exited ${failedChunk[2]}, not with failed tests` };
			chunk = { label: failedChunk[1], argv: [], files: new Set(), expectCommand: true };
		} else if (PASSED_CHUNKS.test(line)) {
			afterPassedSummary = true;
		} else if (chunk) {
			const file = FAILED_TEST.exec(line)?.[1];
			if (file) chunk.files.add(file.replaceAll("\\", "/"));
		}
	}
	const problem = close();
	if (problem) return { problem };
	if (retries.length === 0 || retries.length !== expected) {
		return { problem: `the report names ${retries.length} failed chunks, not ${expected ?? "an unknown number"}` };
	}
	return { retries };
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

/** Runs `argv`, writing its stdout to the job log as it comes; returns that output in full and the exit code. */
async function runLogged(argv: string[], cwd: string, env?: Record<string, string | undefined>) {
	const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "inherit" });
	let output = "";
	const decoder = new TextDecoder();
	const log = new JobLog(text => process.stdout.write(text));
	for await (const bytes of child.stdout) {
		const text = decoder.decode(bytes, { stream: true });
		output += text;
		log.push(text);
	}
	log.end();
	return { output, exitCode: await child.exited };
}

/** The environment `ci-test-ts.ts` gives its test children (its `buildChildEnv`): hermetic, with credentials removed. */
const CREDENTIAL_VARIABLE =
	/^(AWS_|GOOGLE_CLOUD_)|_(API_KEY|OAUTH_TOKEN)$|BEARER_TOKEN|^(GITHUB_TOKEN|GH_TOKEN|COPILOT_GITHUB_TOKEN|GOOGLE_APPLICATION_CREDENTIALS)$/;

function testEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {
		...process.env,
		GITHUB_ACTIONS: "",
		PI_TEST_RUNTIME: "1",
		BUN_JSC_useConcurrentGC: "0",
		BUN_JSC_numberOfGCMarkers: "1",
	};
	for (const key of Object.keys(env)) {
		if (CREDENTIAL_VARIABLE.test(key)) delete env[key];
	}
	return env;
}

/**
 * Runs each failed chunk's failing test files once more. Returns the exit code for the job: 0 only when every
 * file passed this time, with a warning and a job-summary entry so the flake stays visible.
 */
async function retryFailedFiles(output: string, repoRoot: string, mode: string): Promise<number> {
	const plan = retryPlan(output);
	if ("problem" in plan) {
		console.log(`::notice::Failures not retried: ${plan.problem}`);
		return 1;
	}
	for (const retry of plan.retries) {
		const argv = retry.argv;
		console.log(`\n==> Retrying ${retry.label}\n$ ${argv.join(" ")}`);
		const { exitCode } = await runLogged(argv, path.join(repoRoot, retry.cwd), testEnv());
		if (exitCode !== 0) {
			console.log(`::error::${retry.label} failed again on retry.`);
			return 1;
		}
	}
	const flaky = plan.retries.flatMap(retry => retry.files.map(file => `${retry.cwd}/${file}`));
	for (const file of flaky) console.log(`::warning::Flaky: ${file} failed, then passed on retry.`);
	if (process.env.GITHUB_STEP_SUMMARY) {
		const lines = flaky.map(file => `- ${file}`).join("\n");
		await fs.appendFile(
			process.env.GITHUB_STEP_SUMMARY,
			`### Passed on retry (${mode})\n\nThese test files failed, then passed when their chunk ran again:\n\n${lines}\n`,
		);
	}
	return 0;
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
	const { output, exitCode } = await runLogged(runner, repoRoot);
	// The exit code is set, not passed to process.exit(), which would cut off output still on its way to a pipe.
	if (strict) {
		process.exitCode = exitCode === 0 ? 0 : await retryFailedFiles(output, repoRoot, mode);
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
