import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	hasActiveWaivers,
	JobLog,
	judge,
	type Quarantine,
	type QuarantineRow,
	retryPlan,
	rowIsValid,
} from "./upstream-tests";

// Shaped as `scripts/ci-test-ts.ts <mode> --full` prints a failed run, with
// Bun 1.4's own output inside each chunk.
const LABEL = "packages/coding-agent (native/tooling/browser/unit bucket; 917 files; parallel=1 chunk 73/92; 10 files)";
const FILE = "test/tools/browser-tab-worker-startup.test.ts";
const KNOWN_NAME = "browser tabs whose renderer crashed > cancels";
const KNOWN = new Set([`packages/coding-agent/${FILE} > ${KNOWN_NAME}`]);

const failure = (name: string) => [
	"error: expect(received).toBe(expected)",
	"",
	"Expected: 0",
	"Received: 1",
	`(fail) ${name} [2511.40ms]`,
];
const summary = (pass: number, fail: number, extra: string[] = []) => [
	"",
	` ${pass} pass`,
	` ${fail} fail`,
	...extra,
	" 236 expect() calls",
	`Ran ${pass + fail} tests across 10 files. [145.80s]`,
];
const chunk = (label: string, exit: number, body: string[]) => [
	`==> [73/92] ${label} (FAILED exit ${exit}, 145.8s)`,
	"$ bun test test/tools/browser-tab-call.test.ts --parallel=1 --timeout=30000",
	"bun test v1.4.2 (744846f84) 1x PARALLEL",
	...body,
];
function run(chunks: string[][], failed = chunks.length): string {
	return [
		`==> [72/92] packages/coding-agent (native/tooling/browser/unit bucket; chunk 72/92) (ok, 62.2s)`,
		"$ bun test test/tools/browser-tab-call.test.ts --parallel=1 --timeout=30000",
		...chunks.flat(),
		"",
		`${failed} of 92 test chunk(s) FAILED`,
	].join("\n");
}
const knownOnly = chunk(LABEL, 1, ["", `${FILE}:`, ...failure(KNOWN_NAME), ...summary(110, 1)]);

describe("a failed bucket", () => {
	it("passes when every failure is a known upstream failure", () => {
		expect(judge(1, run([knownOnly]), KNOWN)).toEqual({
			known: [`packages/coding-agent/${FILE} > ${KNOWN_NAME}`],
			quarantined: [],
			problems: [],
		});
	});

	it("ignores Bun's closing list of the failures it already reported", () => {
		const body = ["", `${FILE}:`, ...failure(KNOWN_NAME), "", "1 tests failed:", `(fail) ${KNOWN_NAME}`];
		expect(judge(1, run([chunk(LABEL, 1, [...body, ...summary(110, 1)])]), KNOWN).problems).toEqual([]);
	});

	it("does not credit a failure in a long-named file to the known file before it", () => {
		const long = `test/${"deep/".repeat(120)}other.test.ts`;
		const body = ["", `${FILE}:`, ...failure(KNOWN_NAME), "", `${long}:`, ...failure(KNOWN_NAME), ...summary(109, 2)];
		expect(judge(1, run([chunk(LABEL, 1, body)]), KNOWN).problems).toEqual([
			`failed: packages/coding-agent/${long} > ${KNOWN_NAME}`,
		]);
	});

	it("fails when a test file threw while loading beside a known failure", () => {
		const body = [
			"",
			`${FILE}:`,
			...failure(KNOWN_NAME),
			"",
			"test/tools/browser-targets.test.ts:",
			"",
			"# Unhandled error between tests",
			"-------------------------------",
			"error: init broke",
			"-------------------------------",
			...summary(109, 2, [" 1 error"]),
		];
		expect(judge(1, run([chunk(LABEL, 1, body)]), KNOWN).problems).toEqual([
			`${LABEL}: an error outside any test`,
			`${LABEL}: Bun counted 1 errors outside tests`,
			`${LABEL}: Bun counted 2 failures and named 1`,
		]);
	});

	it("fails on any test it does not list", () => {
		const other = chunk("packages/mnemopi", 1, [
			"",
			"test/embeddings.test.ts:",
			...failure("sends a User-Agent"),
			...summary(6, 1),
		]);
		expect(judge(1, run([knownOnly, other]), KNOWN).problems).toEqual([
			"failed: packages/mnemopi/test/embeddings.test.ts > sends a User-Agent",
		]);
	});

	it("fails when a chunk was killed, crashed or did not finish", () => {
		const killed = chunk(LABEL, 137, ["", `${FILE}:`, ...failure(KNOWN_NAME)]);
		expect(judge(1, run([killed]), KNOWN).problems).toEqual([`${LABEL}: exited 137, not with failed tests`]);
		const cut = chunk(LABEL, 1, ["", `${FILE}:`, ...failure(KNOWN_NAME)]);
		expect(judge(1, run([cut]), KNOWN).problems).toEqual([`${LABEL}: Bun did not finish its report`]);
	});

	it("fails when a failure cannot be placed in a test file", () => {
		const body = [...failure(KNOWN_NAME), ...summary(110, 1)];
		expect(judge(1, run([chunk(LABEL, 1, body)]), KNOWN).problems).toEqual([
			`failed: packages/coding-agent: ${KNOWN_NAME}`,
		]);
	});

	it("fails when the run's report is incomplete or missing", () => {
		expect(judge(1, run([knownOnly], 2), KNOWN).problems).toEqual([
			"the runner says 2 chunks failed; 1 were reported",
		]);
		// The sequential path, or a runner that never started, prints no summary.
		expect(judge(1, "error: Unknown mode: definitely-not-a-mode", KNOWN).problems).toEqual([
			"the runner printed no failure summary",
		]);
		expect(judge(2, run([knownOnly]), KNOWN).problems).toEqual(["the runner exited 2, not with failed tests"]);
	});
});

describe("the flake quarantine", () => {
	const FLAKY = "saves each tab's downloads";
	const row: QuarantineRow = {
		id: "downloads",
		test: `packages/coding-agent/${FILE} > ${FLAKY}`,
		signature: '.crdownload",',
		owner: "Browser tool",
		quarantined: "2026-11-18",
		expires: "2026-11-25",
	};
	const strayFile = ["error: expect(received).toEqual(expected)", "", "- []", "+ [", '+   "0a1d.crdownload",', "+ ]"];
	const flaky = (error: string[]) =>
		chunk(LABEL, 1, [
			"",
			`${FILE}:`,
			"(pass) an earlier test [1.00ms]",
			...error,
			`(fail) ${FLAKY} [2199.58ms]`,
			...summary(110, 1),
		]);
	const on = (today: string): Quarantine => ({ rows: [row], today });

	it("lets a failure through when it shows the row's signature, and reports it", () => {
		expect(judge(1, run([flaky(strayFile)]), new Set(), on("2026-11-25"))).toEqual({
			known: [],
			quarantined: [{ test: row.test, row: "downloads", owner: "Browser tool", expires: "2026-11-25" }],
			problems: [],
		});
	});

	it("blocks the same test failing another way", () => {
		const timeout = ["error: Test timed out after 30000ms"];
		expect(judge(1, run([flaky(timeout)]), new Set(), on("2026-11-20")).problems).toEqual([`failed: ${row.test}`]);
	});

	it("reads the signature only from the failing test's own output", () => {
		const body = ["", `${FILE}:`, ...strayFile, "(pass) an earlier test [1.00ms]", `(fail) ${FLAKY} [2.00ms]`];
		const judged = judge(1, run([chunk(LABEL, 1, [...body, ...summary(110, 1)])]), new Set(), on("2026-11-20"));
		expect(judged.problems).toEqual([`failed: ${row.test}`]);
	});

	it("blocks again from the day after the row expires, and without rows", () => {
		expect(judge(1, run([flaky(strayFile)]), new Set(), on("2026-11-26")).problems).toEqual([`failed: ${row.test}`]);
		expect(judge(1, run([flaky(strayFile)]), new Set()).problems).toEqual([`failed: ${row.test}`]);
	});

	it("never matches a row whose dates are not canonical or span more than a week", () => {
		for (const dates of [
			{ quarantined: "2026-11-18", expires: "2026-11-2" },
			{ quarantined: "2026-11-18", expires: "2026-11-31" },
			{ quarantined: "2026-11-18", expires: "2026-11-26" },
			{ quarantined: "2026-11-18", expires: "2026-11-17" },
		]) {
			const bad = { ...row, ...dates };
			expect(rowIsValid(bad)).toBe(false);
			const judged = judge(1, run([flaky(strayFile)]), new Set(), { rows: [bad], today: "2026-11-18" });
			expect(judged.problems).toEqual([`failed: ${row.test}`]);
		}
	});

	it("uses quiet mode only when no known failure or unexpired quarantine row is active", () => {
		expect(hasActiveWaivers(new Set(), { rows: [], today: "2026-11-20" })).toBe(false);
		expect(hasActiveWaivers(KNOWN, { rows: [], today: "2026-11-20" })).toBe(true);
		expect(hasActiveWaivers(new Set(), on("2026-11-25"))).toBe(true);
		expect(hasActiveWaivers(new Set(), on("2026-11-26"))).toBe(false);
		expect(hasActiveWaivers(new Set(), { rows: [row], today: "invalid" })).toBe(false);
	});

	it("keeps every row exact and a week long", async () => {
		const register = await Bun.file(path.join(import.meta.dir, "ci-quarantine.json")).json();
		const ids = new Set<string>();
		for (const entry of register.rows as QuarantineRow[]) {
			expect(ids.has(entry.id)).toBe(false);
			ids.add(entry.id);
			expect(entry.test).toMatch(/^packages\/[^ ]+\.test\.[cm]?[jt]sx? > .+ > .+/);
			expect(entry.signature.trim().length).toBeGreaterThan(5);
			expect(entry.owner.length).toBeGreaterThan(0);
			expect(rowIsValid(entry)).toBe(true);
		}
	});
});

describe("the job log", () => {
	it("cuts an oversized line however it arrives and keeps every other line whole", () => {
		let written = "";
		const log = new JobLog(text => {
			written += text;
		});
		const huge = "u".repeat(512 * 1024);
		const marker = `(pass) recovers > opaque trailer: overflow=${huge}`;
		const output = `test/a.test.ts:\n${marker}\n(fail) next [1.00ms]\nlast line`;
		for (let at = 0; at < output.length; at += 65_536) log.push(output.slice(at, at + 65_536));
		log.end();

		const lines = written.split("\n");
		expect(lines).toHaveLength(4);
		expect([lines[0], lines[2], lines[3]]).toEqual(["test/a.test.ts:", "(fail) next [1.00ms]", "last line"]);
		expect(lines[1]).toStartWith("(pass) recovers > opaque trailer: overflow=uuu");
		expect(lines[1]).toEndWith("more characters)");
		expect(lines[1].length).toBeLessThan(5_000);
	});
});

describe("the retry of failed chunks", () => {
	// Shaped as `ci-test-ts.ts <mode>` prints a failed quiet run.
	const COMMAND = "bun test --only-failures a.test.ts b.test.ts --parallel=2 --timeout=120000";
	const report = (exit: number, tests: string[], footer = " 1 chunks passed\n 1 failed", detail: string[] = []) =>
		[
			"✓ packages/utils [3.1s]",
			"✗ packages/coding-agent (UI/TUI bucket; chunk 2/9) [20.0s] — a.test.ts > x",
			"",
			`✗ packages/coding-agent (UI/TUI bucket; chunk 2/9) (exit ${exit})`,
			`$ ${COMMAND}`,
			"",
			...tests.map(test => `  ✗ ${test}`),
			"error: expect(received).toBe(expected)",
			...detail,
			"(fail) x [5.00ms]",
			"",
			footer,
		].join("\n");

	it("runs the chunk's own command again, every file included", () => {
		expect(retryPlan(report(1, ["a.test.ts > s > x", "a.test.ts > s > y"]))).toEqual({
			retries: [
				{
					label: "packages/coding-agent (UI/TUI bucket; chunk 2/9)",
					cwd: "packages/coding-agent",
					argv: ["bun", "test", "--only-failures", "a.test.ts", "b.test.ts", "--parallel=2", "--timeout=120000"],
					files: ["a.test.ts"],
				},
			],
		});
	});

	it("ignores `$` commands and `N failed` lines printed inside a failing test's output", () => {
		const output = report(1, ["a.test.ts > s > x"], " 1 chunks passed\n 1 failed", [
			"  $ echo not-the-test-command",
			"  2 failed",
			"  ✗ b.test.ts > s > y",
		]);
		expect(retryPlan(output)).toEqual({
			retries: [
				{
					label: "packages/coding-agent (UI/TUI bucket; chunk 2/9)",
					cwd: "packages/coding-agent",
					argv: ["bun", "test", "--only-failures", "a.test.ts", "b.test.ts", "--parallel=2", "--timeout=120000"],
					files: ["a.test.ts", "b.test.ts"],
				},
			],
		});
	});

	it("retries nothing that crashed, names no file, or the report does not account for", () => {
		expect(retryPlan(report(139, ["a.test.ts > x"]))).toEqual({
			problem: "packages/coding-agent (UI/TUI bucket; chunk 2/9): exited 139, not with failed tests",
		});
		expect(retryPlan(report(1, []))).toEqual({
			problem: "packages/coding-agent (UI/TUI bucket; chunk 2/9): the report names no command or failing test file",
		});
		expect(retryPlan(report(1, ["a.test.ts > x"], " 1 chunks passed\n 2 failed"))).toEqual({
			problem: "the report names 1 failed chunks, not 2",
		});
		const projectTool = report(1, ["tui.test.ts > x"]).replaceAll(
			"packages/coding-agent (UI/TUI bucket; chunk 2/9)",
			".omp/tests (project-local TUI debug tool)",
		);
		expect(retryPlan(projectTool)).toEqual({
			problem: ".omp/tests (project-local TUI debug tool): the report does not say which folder it ran in",
		});
	});
});
