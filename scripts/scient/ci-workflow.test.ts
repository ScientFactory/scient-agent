// Run the shell steps from the checked-in workflows with real Git trees and
// job results. The Actions service itself is exercised by hosted CI.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

interface Step {
	id?: string;
	name?: string;
	run: string;
	if?: string;
	uses?: string;
	"continue-on-error"?: boolean;
	with: Record<string, string>;
}
interface Job {
	name?: string;
	if?: string;
	needs: string[] | string;
	strategy: { matrix: { target: string[]; include: { target: string }[] } };
	steps: Step[];
	with: Record<string, string | boolean>;
	uses?: string;
}
interface WorkflowFile {
	on?: {
		push?: { branches?: string[] };
		pull_request?: { branches?: string[]; types?: string[] };
	};
	concurrency?: { group?: string; "cancel-in-progress"?: string };
	jobs: Record<string, Job>;
}
const repo = path.resolve(import.meta.dir, "../..");
async function workflowFile(name: string): Promise<WorkflowFile> {
	const yaml = await Bun.file(path.join(repo, ".github/workflows", `${name}.yml`)).text();
	return Bun.YAML.parse(yaml) as WorkflowFile;
}
async function workflow(name: string): Promise<Record<string, Job>> {
	return (await workflowFile(name)).jobs;
}
const expression = (value: string) => `\${{ ${value} }}`;
const ciFile = await workflowFile("scient");
const ci = ciFile.jobs;
const { native } = await workflow("scient-native");
const platform = await workflow("scient-platform");
let temp: string;
beforeEach(async () => {
	temp = await fs.mkdtemp(path.join(os.tmpdir(), "scient-workflow-"));
});
afterEach(async () => {
	await fs.rm(temp, { recursive: true, force: true });
});

function shell(script: string, cwd: string, env: Record<string, string>) {
	return $`bash -e -o pipefail -c ${script}`
		.cwd(cwd)
		.env({ ...process.env, ...env })
		.quiet();
}

function parseOutputs(text: string): Record<string, string> {
	return Object.fromEntries(
		text
			.trim()
			.split("\n")
			.filter(Boolean)
			.map(line => line.split("=")),
	);
}

describe("workflow triggers", () => {
	it("runs push CI only on main, triggers PR CI on ready_for_review and ci:full labels, and isolates unrelated labels", () => {
		expect(ciFile.on?.push?.branches).toEqual(["main"]);
		expect(ciFile.on?.pull_request?.branches).toEqual(["main"]);
		expect(ciFile.on?.pull_request?.types).toEqual([
			"opened",
			"synchronize",
			"reopened",
			"ready_for_review",
			"labeled",
		]);
		const ignoredLabel =
			"github.event_name == 'pull_request' && github.event.action == 'labeled' && github.event.label.name != 'ci:full'";
		expect(ciFile.concurrency?.group).toContain(ignoredLabel);
		expect(ci["release-version"].if).toContain(ignoredLabel);
		expect(ci.divergence.if).toContain(ignoredLabel);
		expect(ci.passed.if).toContain(ignoredLabel);
		// Draft Linux-only runs and ignored label events must never publish under `CI passed`.
		expect(ci.passed.name).toContain("Draft CI passed (Linux only)");
		expect(ci.passed.name).toContain("Ignored label event");
		expect(ci.passed.name).toContain("'CI passed'");
	});
});

describe("CI scope and per-platform compression", () => {
	it("fast-tracks drafts to Linux x64, runs all platforms when ready or ci:full, and selects compression by changed paths", async () => {
		const select = ci["release-version"].steps.find(step => step.id === "scope")!;
		const output = path.join(temp, "output");
		const cwd = path.join(temp, "checkout");
		await fs.mkdir(cwd);
		const git = (args: string[]) =>
			$`git -C ${cwd} -c user.name=fixture -c user.email=fixture@example.org ${args}`.quiet();
		await git(["init", "-q"]);
		await git(["commit", "--allow-empty", "-qm", "fixture base"]);
		async function commit(message: string) {
			await git(["add", "-A"]);
			await git(["commit", "-qm", message]);
		}
		async function scope(event: string, draft = false, fullLabel = false) {
			await Bun.write(output, "");
			await shell(select.run, cwd, {
				GITHUB_EVENT_NAME: event,
				RUNNER_TEMP: temp,
				GITHUB_OUTPUT: output,
				PR_DRAFT: String(draft),
				PR_FULL_LABEL: String(fullLabel),
			});
			return parseOutputs(await Bun.file(output).text());
		}

		await Bun.write(path.join(cwd, "packages/ai/src/query with\na newline.ts"), "a");
		await Bun.write(path.join(cwd, "scripts/scient/divergences.json"), "{}");
		await commit("ordinary change");
		expect(await scope("pull_request", true, false)).toEqual({
			"full-platforms": "false",
			"full-compression": "false",
		});
		expect(await scope("pull_request", true, true)).toEqual({
			"full-platforms": "true",
			"full-compression": "false",
		});
		expect(await scope("pull_request", false, false)).toEqual({
			"full-platforms": "true",
			"full-compression": "false",
		});
		expect(await scope("push")).toEqual({
			"full-platforms": "true",
			"full-compression": "true",
		});
		expect(await scope("workflow_dispatch")).toEqual({
			"full-platforms": "true",
			"full-compression": "true",
		});

		for (const file of [
			".github/workflows/scient.yml",
			"scripts/ci-macos-sign.sh",
			"scripts/ci-release-checksums.ts",
			"packages/coding-agent/scripts/build-binary.ts",
			"packages/natives/scripts/embed-native.ts",
			"scripts/macos-entitlements.plist",
			"unknown/release-assembly",
			"packages/utils/src/scient/product.ts",
		]) {
			await Bun.write(path.join(cwd, file), file);
			await commit("change packaging");
			expect(await scope("pull_request", false, false), file).toEqual({
				"full-platforms": "true",
				"full-compression": "true",
			});
			// Drafts without `ci:full` still stay on the fast Linux path until ready for review.
			expect(await scope("pull_request", true, false), `${file} draft`).toEqual({
				"full-platforms": "false",
				"full-compression": "false",
			});
		}
		await fs.rename(path.join(cwd, "scripts/ci-macos-sign.sh"), path.join(cwd, "README.md"));
		await commit("move signer to ordinary path");
		expect(await scope("pull_request", false, false)).toEqual({
			"full-platforms": "true",
			"full-compression": "true",
		});

		// Compression runs per platform inside scient-platform.yml (Linux x64 always, others per full-compression).
		expect(ci["linux-x64"].with.compress).toBe(true);
		expect(ci.platforms.if).toBe("needs.release-version.outputs.full-platforms == 'true'");
		expect(ci.platforms.with.compress).toBe(expression("needs.release-version.outputs.full-compression == 'true'"));
		expect(platform.compress.uses).toBe("./.github/workflows/scient-compress.yml");
		expect(platform.compress.needs).toEqual(["build", "sign-macos"]);
	});

	it("compresses the final platform artifact and rejects a checksum from different bytes", async () => {
		const { compress } = await workflow("scient-compress");
		const sign = platform["sign-macos"];
		const download = compress.steps.find(s => s.uses?.startsWith("actions/download-artifact@"))!;
		const signed = sign.steps.find(s => s.uses?.startsWith("actions/upload-artifact@"))!;
		expect(download.with.name).toBe(signed.with.name);
		const pack = compress.steps.find(s => s.run)!;
		for (const target of [
			String(ci["linux-x64"].with.target),
			...ci.platforms.strategy.matrix.include.map(entry => entry.target),
		]) {
			const cwd = path.join(temp, target, "release");
			await fs.mkdir(cwd, { recursive: true });
			const binary = `scient-agent-${target}${target.startsWith("windows") ? ".exe" : ""}`;
			const contents = `final bytes for ${target}`;
			await Bun.write(path.join(cwd, binary), contents);
			const digest = new Bun.CryptoHasher("sha256").update(contents).digest("hex");
			await Bun.write(path.join(cwd, binary + ".sha256"), `${digest}  ${binary}\n`);
			await shell(pack.run, cwd, { TARGET: target });
			const compressed = path.resolve(cwd, "../compressed", binary + ".zst");
			expect(await $`zstd -dq --long=27 -c ${compressed}`.text()).toBe(contents);
			await $`sha256sum -c ${binary + ".zst.sha256"}`.cwd(path.dirname(compressed)).quiet();
			await Bun.write(path.join(cwd, binary), "different payload");
			await fs.rm(path.dirname(compressed), { recursive: true });
			expect((await shell(pack.run, cwd, { TARGET: target }).nothrow()).exitCode).not.toBe(0);
			expect(await Bun.file(compressed).exists()).toBe(false);
		}
	});

	it("CI passed accepts only the expected draft skip and requires every selected job to succeed", async () => {
		const passed = ci.passed;
		const needs = passed.needs as string[];
		expect(needs).toContain("fast-checks");
		expect(needs).toContain("platforms");
		expect(needs).toContain("linux-x64");
		async function gate(
			fullPlatforms: string,
			fullCompression: string,
			platformsResult: string,
			linux = "success",
			fastChecks = "success",
		) {
			const jobs = Object.fromEntries(needs.map(name => [name, { result: "success", outputs: {} }]));
			jobs["release-version"].outputs = {
				"full-platforms": fullPlatforms,
				"full-compression": fullCompression,
			};
			jobs.platforms.result = platformsResult;
			jobs["linux-x64"].result = linux;
			jobs["fast-checks"].result = fastChecks;
			return (await shell(passed.steps[0].run, temp, { JOBS: JSON.stringify(jobs) }).nothrow()).exitCode;
		}
		expect(await gate("false", "false", "skipped")).toBe(0);
		expect(await gate("true", "false", "success")).toBe(0);
		expect(await gate("true", "true", "success")).toBe(0);
		// Invalid combinations and failures must fail the gate.
		expect(await gate("false", "true", "skipped")).not.toBe(0);
		expect(await gate("false", "false", "success")).not.toBe(0);
		for (const result of ["skipped", "failure", "cancelled"]) {
			expect(await gate("true", "true", result)).not.toBe(0);
			expect(await gate("false", "false", "skipped", result)).not.toBe(0);
			expect(await gate("false", "false", "skipped", "success", result)).not.toBe(0);
		}
		expect(await gate("", "false", "skipped")).not.toBe(0);
	});
});

describe("fast checks and macOS test isolation", () => {
	it("runs fast checks without waiting for native builds and keeps macOS suites independent and complete", async () => {
		expect(ci["fast-checks"].needs).toBe("release-version");
		const fastRuns = ci["fast-checks"].steps.map(step => step.run ?? "").join("\n");
		expect(fastRuns).toContain("rename-identity.ts --check");
		expect(fastRuns).toContain("rename-wording.ts --check");
		expect(fastRuns).toContain("bun run check:ts");
		expect(fastRuns).toContain("packages/browser-relay");

		// Every packages/<pkg>/test/scient directory must be covered by an independent darwin-arm64 step.
		const tracked = (await $`git -C ${repo} ls-files -z -- 'packages/*/test/scient/*.test.ts'`.quiet().text())
			.split("\0")
			.filter(Boolean);
		const scientPackages = [...new Set(tracked.map(file => file.split("/")[1]))].sort();
		expect(scientPackages.length).toBeGreaterThan(0);

		const macTestSteps = platform.build.steps.filter(step => step.id?.startsWith("test-"));
		for (const step of macTestSteps) {
			expect(step["continue-on-error"]).toBe(true);
		}
		const macRuns = macTestSteps.map(step => step.run).join("\n");
		for (const pkg of scientPackages) {
			expect(macRuns, `packages/${pkg}/test/scient must run on darwin-arm64`).toContain(`--cwd=packages/${pkg}`);
		}

		// The macOS results check must fail if any test group did not succeed.
		const checkStep = platform.build.steps.find(step => step.name === "Check macOS test results")!;
		expect(
			(
				await shell(checkStep.run, temp, {
					UTILS: "success",
					NATIVES: "success",
					AGENT: "success",
					AI: "success",
					CODING_AGENT: "success",
				}).nothrow()
			).exitCode,
		).toBe(0);
		expect(
			(
				await shell(checkStep.run, temp, {
					UTILS: "failure",
					NATIVES: "success",
					AGENT: "success",
					AI: "success",
					CODING_AGENT: "success",
				}).nothrow()
			).exitCode,
		).not.toBe(0);

		// Unsigned macOS build skips duplicate probes; verify-macos runs both on the signed binary.
		for (const probe of ["isolation-check.ts", "responsiveness-check.ts"]) {
			expect(platform.build.steps.find(step => step.run?.includes(probe))?.if).toBe("inputs.signed-runner == ''");
			expect(platform["verify-macos"].steps.find(step => step.run?.includes(probe))).toBeDefined();
		}

		// Consumer type checking runs again after installing generated native declarations on Linux x64 and macOS arm64.
		const nativeTypeCheck = platform.build.steps.find(
			step => step.name === "Check types against generated native declarations",
		);
		expect(nativeTypeCheck?.if).toBe("inputs.target == 'linux-x64' || inputs.target == 'darwin-arm64'");
		expect(nativeTypeCheck?.run).toContain("check:types");
	});
});

describe("shared test timing snapshot", () => {
	it("restores the timing snapshot once per run as an artifact and saves merged updates only on main pushes", () => {
		const baseJob = ci["test-timings-base"];
		expect(baseJob.needs).toBe("release-version");
		const restore = baseJob.steps.find(step => step.name === "Restore shared test timing snapshot");
		expect(restore?.uses).toStartWith("actions/cache/restore@");
		expect(restore?.with.path).toBe("node_modules/.cache/omp-test-timings.json");
		expect(restore?.with["restore-keys"]).toContain("scient-test-timings-v1-");
		const publish = baseJob.steps.find(step => step.name === "Publish run timing snapshot");
		expect(publish?.uses).toStartWith("actions/upload-artifact@");
		expect(publish?.with.name).toBe("timing-snapshot-base");

		// Shards download the single per-run artifact instead of racing independent cache restores.
		const upstream = ci["upstream-tests"];
		expect(upstream.needs).toEqual(["linux-x64-native", "test-timings-base"]);
		expect(upstream.steps.some(step => step.uses?.startsWith("actions/cache/restore@"))).toBe(false);
		const shardDownload = upstream.steps.find(step => step.name === "Download run timing snapshot");
		expect(shardDownload?.uses).toStartWith("actions/download-artifact@");
		expect(shardDownload?.with.name).toBe("timing-snapshot-base");

		const upload = upstream.steps.find(step => step.name === "Upload shard test timings");
		expect(upload?.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
		expect(upload?.with.name).toStartWith("timing-delta-");

		const saveJob = ci["save-test-timings"];
		expect(saveJob.if).toBe("github.event_name == 'push' && github.ref == 'refs/heads/main'");
		expect(saveJob.needs).toEqual(["release-version", "test-timings-base", "upstream-tests"]);
		// Cache saving must never gate pull requests or releases.
		expect(ci.passed.needs as string[]).not.toContain("save-test-timings");
		expect(ci.passed.needs as string[]).toContain("test-timings-base");
		const saveBaseDownload = saveJob.steps.find(step => step.name === "Download run timing snapshot");
		expect(saveBaseDownload?.with.name).toBe("timing-snapshot-base");
		const saveStep = saveJob.steps.find(step => step.uses?.startsWith("actions/cache/save@"));
		expect(saveStep?.with.path).toBe("node_modules/.cache/omp-test-timings.json");
		expect(saveStep?.with.key).toContain("scient-test-timings-v1-");
	});
});

describe("Bun installation", () => {
	it("bypasses the executable cache on Windows ARM64 in both build jobs", async () => {
		for (const job of [native, platform.build]) {
			const setup = job.steps.find(step => step.uses?.startsWith("oven-sh/setup-bun@"));
			expect(setup?.with).toMatchObject({
				"bun-version": expression("inputs.bun-version"),
				"no-cache": expression("inputs.target == 'windows-arm64'"),
			});
		}
	});
});

describe("native addon cache", () => {
	it("gets the same key across refs, saves on main and PRs only, skips tool setup on hits, and misses on toolchain or SDK changes", async () => {
		const step = native.steps.find(s => s.id === "native-env")!;
		const restore = native.steps.find(s => s.id === "native-cache")!;
		const save = native.steps.find(s => s.id === "save-native")!;
		// Use the real key step with controllable tool/SDK output on either host.
		const bin = path.join(temp, "bin");
		await fs.mkdir(bin);
		for (const tool of ["cmake", "xcodebuild", "cc", "xcrun"]) {
			const file = path.join(bin, tool);
			await Bun.write(file, tool === "xcrun" ? '#!/bin/sh\necho "$SDK_BUILD"' : '#!/bin/sh\necho "$COMPILER_BUILD"');
			await fs.chmod(file, 0o755);
		}
		async function environment(event: string, ref: string, sdk = "123", compiler = "abc") {
			const output = path.join(temp, "output");
			await Bun.write(output, "");
			await shell(step.run, repo, {
				PATH: bin + path.delimiter + process.env.PATH,
				GITHUB_EVENT_NAME: event,
				GITHUB_REF: ref,
				RUNNER_TEMP: temp,
				RUNNER_OS: "macOS",
				SDK_BUILD: sdk,
				COMPILER_BUILD: compiler,
				OMP_APPLEFM_DISABLE: "1",
				GITHUB_OUTPUT: output,
			});
			return parseOutputs(await Bun.file(output).text());
		}
		const main = await environment("push", "refs/heads/main");
		expect(main.name).toMatch(/^[0-9a-f]{64}$/);
		expect(main.save).toBe("true");
		expect(await environment("workflow_dispatch", "refs/heads/main")).toEqual(main);
		// PRs save to their own ref-scoped cache (`refs/pull/<n>/merge`) so repeated pushes reuse addons.
		expect(await environment("pull_request", "refs/pull/1/merge")).toEqual(main);
		for (const [event, ref] of [
			["pull_request_target", "refs/heads/main"],
			["workflow_run", "refs/heads/main"],
			["push", "refs/heads/scient/feature"],
			["workflow_dispatch", "refs/heads/untrusted"],
		]) {
			const candidate = await environment(event, ref);
			expect(candidate.name).toBe(main.name);
			expect(candidate.save).toBeUndefined();
		}
		expect((await environment("push", "refs/heads/main", "456")).name).not.toBe(main.name);
		expect((await environment("push", "refs/heads/main", "123", "xyz")).name).not.toBe(main.name);

		// These expressions are expanded by Actions before its cache service sees them.
		expect(restore.with.key).toContain(
			["inputs.target", "matrix.variant", "steps.native-env.outputs.name"].map(expression).join("-"),
		);
		expect(restore.with["restore-keys"]).toBeUndefined();
		expect(save.with.key).toBe(expression("steps.native-cache.outputs.cache-primary-key"));
		expect(save.if).toBe("steps.native-cache.outputs.cache-hit != 'true' && steps.native-env.outputs.save == 'true'");
		for (const name of [
			"Install build tools",
			"Install dependencies",
			"Build the native addon",
			"Strip the native addons",
		]) {
			expect(native.steps.find(s => s.name === name)?.if).toBe("steps.native-cache.outputs.cache-hit != 'true'");
		}
		for (const name of ["Stamp the build id", "Build the binary"]) {
			const buildStep = platform.build.steps.find(s => s.name === name);
			expect(buildStep).toBeDefined();
			expect(buildStep?.if).toBeUndefined();
		}
		expect(save.with.path).toBe(restore.with.path);
		expect(save.with.path.trim().split("\n")).toEqual([
			"packages/natives/native/*.node",
			"packages/natives/native/index.d.ts",
		]);
	}, 20000);
});
