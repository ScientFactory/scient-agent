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
	with: Record<string, string>;
}
interface Job {
	if?: string;
	needs: string[];
	strategy: { matrix: { target: string[]; include: { target: string }[] } };
	steps: Step[];
	with: Record<string, string>;
	uses?: string;
}
interface WorkflowFile {
	on?: {
		push?: { branches?: string[] };
		pull_request?: { branches?: string[] };
	};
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

describe("workflow triggers", () => {
	it("runs push CI only on main so scient/* PR branches do not trigger duplicate push + pull_request matrices", () => {
		expect(ciFile.on?.push?.branches).toEqual(["main"]);
		expect(ciFile.on?.pull_request?.branches).toEqual(["main"]);
	});
});

describe("release compression", () => {
	it("selects Linux x64 alone for ordinary PRs and all targets for packaging, including a rename out of scripts", async () => {
		const select = ci["release-version"].steps.find(step => step.id === "compression")!;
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
		async function full(event: string) {
			await Bun.write(output, "");
			await shell(select.run, cwd, { GITHUB_EVENT_NAME: event, RUNNER_TEMP: temp, GITHUB_OUTPUT: output });
			return (await Bun.file(output).text()).trim();
		}
		await Bun.write(path.join(cwd, "packages/ai/src/query with\na newline.ts"), "a");
		await Bun.write(path.join(cwd, "scripts/scient/divergences.json"), "{}");
		await commit("ordinary change");
		expect(await full("pull_request")).toBe("full=false");
		expect(await full("push")).toBe("full=true");
		expect(await full("workflow_dispatch")).toBe("full=true");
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
			expect(await full("pull_request"), file).toBe("full=true");
		}
		await fs.rename(path.join(cwd, "scripts/ci-macos-sign.sh"), path.join(cwd, "README.md"));
		await commit("move signer to ordinary path");
		expect(await full("pull_request")).toBe("full=true");

		expect(ci["compress-linux-x64"].with.target).toBe("linux-x64");
		expect(ci["compress-linux-x64"].if).toBeUndefined();
		expect(ci["compress-platforms"].strategy.matrix.target.toSorted()).toEqual(
			ci.platforms.strategy.matrix.include.map(entry => entry.target).toSorted(),
		);
		expect(ci["compress-platforms"].if).toBe("needs.release-version.outputs.full-compression == 'true'");
	});

	it("compresses the final platform artifact and rejects a checksum from different bytes", async () => {
		const { compress } = await workflow("scient-compress");
		const { "sign-macos": sign } = await workflow("scient-platform");
		const download = compress.steps.find(s => s.uses?.startsWith("actions/download-artifact@"))!;
		const signed = sign.steps.find(s => s.uses?.startsWith("actions/upload-artifact@"))!;
		expect(download.with.name).toBe(signed.with.name);
		const pack = compress.steps.find(s => s.run)!;
		for (const target of [ci["compress-linux-x64"].with.target, ...ci["compress-platforms"].strategy.matrix.target]) {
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

	it("CI passed accepts only the expected skip and requires every selected job to succeed", async () => {
		const passed = ci.passed;
		expect(passed.needs).toContain("compress-platforms");
		expect(passed.needs).toContain("compress-linux-x64");
		async function gate(full: string, extra: string, linux = "success", platforms = "success") {
			const jobs = Object.fromEntries(passed.needs.map(name => [name, { result: "success", outputs: {} }]));
			jobs["release-version"].outputs = { "full-compression": full };
			jobs["compress-platforms"].result = extra;
			jobs["compress-linux-x64"].result = linux;
			jobs.platforms.result = platforms;
			return (await shell(passed.steps[0].run, temp, { JOBS: JSON.stringify(jobs) }).nothrow()).exitCode;
		}
		expect(await gate("false", "skipped")).toBe(0);
		expect(await gate("true", "success")).toBe(0);
		for (const result of ["skipped", "failure", "cancelled"]) {
			expect(await gate("true", result)).not.toBe(0);
			expect(await gate("false", "skipped", result)).not.toBe(0);
			expect(await gate("false", "skipped", "success", result)).not.toBe(0);
		}
		expect(await gate("", "skipped")).not.toBe(0);
	});
});

describe("Bun installation", () => {
	it("bypasses the executable cache on Windows ARM64 in both build jobs", async () => {
		const { build } = await workflow("scient-platform");
		for (const job of [native, build]) {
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
			return Object.fromEntries(
				(await Bun.file(output).text())
					.trim()
					.split("\n")
					.map(line => line.split("=")),
			);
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
		const { build } = await workflow("scient-platform");
		for (const name of ["Stamp the build id", "Build the binary"]) {
			const step = build.steps.find(s => s.name === name);
			expect(step).toBeDefined();
			expect(step?.if).toBeUndefined();
		}
		expect(save.with.path).toBe(restore.with.path);
		expect(save.with.path.trim().split("\n")).toEqual([
			"packages/natives/native/*.node",
			"packages/natives/native/index.d.ts",
		]);
	}, 20000);
});
