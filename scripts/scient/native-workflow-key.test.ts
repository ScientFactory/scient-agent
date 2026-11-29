import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { nativeSourceKey, nativeWorkflowKey } from "./native-workflow-key";

function fixture() {
	return {
		env: { RUSTFLAGS: "-C opt-level=2" },
		jobs: {
			native: {
				steps: [{ run: "compile" }, { id: "save-native", uses: "actions/cache/save@v6" }, { run: "upload" }],
			},
		},
	};
}

describe("native addon cache key", () => {
	it("reuses compiled addons when only artifact upload changes", () => {
		const workflow = fixture();
		const before = nativeWorkflowKey(workflow);
		workflow.jobs.native.steps[2].run = "upload a different way";
		expect(nativeWorkflowKey(workflow)).toBe(before);
	});

	it("invalidates the cache when the compile command or build environment changes", () => {
		const workflow = fixture();
		const before = nativeWorkflowKey(workflow);
		workflow.jobs.native.steps[0].run = "compile with another toolchain";
		expect(nativeWorkflowKey(workflow)).not.toBe(before);

		const newCommand = nativeWorkflowKey(workflow);
		workflow.env.RUSTFLAGS = "-C opt-level=1";
		expect(nativeWorkflowKey(workflow)).not.toBe(newCommand);
	});

	it("refuses to reuse an addon when the cache save boundary is missing", () => {
		const workflow = fixture();
		workflow.jobs.native.steps.splice(1, 1);
		expect(() => nativeWorkflowKey(workflow)).toThrow("Missing native cache save");
	});
});

it("shares unchanged inputs across revisions and misses for each class of changed native input", async () => {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "scient-addon-key-"));
	try {
		await $`git -C ${repo} init -q`;
		async function key() {
			await $`git -C ${repo} add -A`;
			const tree = (await $`git -C ${repo} write-tree`.text()).trim();
			return nativeSourceKey(repo, tree);
		}
		const warm = await key();
		await Bun.write(path.join(repo, "packages/coding-agent/src/cli.ts"), "different executable");
		expect(await key()).toBe(warm);
		for (const file of [
			"crates/natives/src/lib.rs",
			"Cargo.lock",
			"rust-toolchain.toml",
			".cargo/config.toml",
			"packages/natives/scripts/build-bindings.ts",
			"packages/natives/native/index.d.ts",
			"scripts/scient/strip-native.ts",
			"bun.lock",
		]) {
			const location = path.join(repo, file);
			await Bun.write(location, "changed input");
			expect(await key(), file).not.toBe(warm);
			await fs.unlink(location);
			expect(await key(), file).toBe(warm);
		}
	} finally {
		await fs.rm(repo, { recursive: true, force: true });
	}
});
