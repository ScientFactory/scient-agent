import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { hasKnownBuildScripts, nativeSourceKey, nativeWorkflowKey } from "./native-workflow-key";

function fixture() {
	return {
		env: { RUSTFLAGS: "-C opt-level=2" },
		jobs: {
			native: {
				env: { CARGO_INCREMENTAL: "0" },
				steps: [
					{ uses: "oven-sh/setup-bun@v2", with: { "no-cache": "false" } },
					{ id: "native-cache", uses: "actions/cache/restore@v6" },
					{ run: "compile" },
					{ id: "save-native", uses: "actions/cache/save@v6" },
					{ run: "upload" },
				],
			},
		},
	};
}

describe("native addon cache key", () => {
	it("reuses compiled addons when setup-bun cache options or artifact upload change", () => {
		const workflow = fixture();
		const before = nativeWorkflowKey(workflow);
		workflow.jobs.native.steps[0].with = { "no-cache": "true" };
		expect(nativeWorkflowKey(workflow)).toBe(before);
		workflow.jobs.native.steps[4].run = "upload a different way";
		expect(nativeWorkflowKey(workflow)).toBe(before);
	});

	it("invalidates the cache when the compile command or build environment changes", () => {
		const workflow = fixture();
		const before = nativeWorkflowKey(workflow);
		workflow.jobs.native.steps[2].run = "compile with another toolchain";
		expect(nativeWorkflowKey(workflow)).not.toBe(before);

		const newCommand = nativeWorkflowKey(workflow);
		workflow.env.RUSTFLAGS = "-C opt-level=1";
		expect(nativeWorkflowKey(workflow)).not.toBe(newCommand);

		const newRootEnv = nativeWorkflowKey(workflow);
		workflow.jobs.native.env.CARGO_INCREMENTAL = "1";
		expect(nativeWorkflowKey(workflow)).not.toBe(newRootEnv);
	});

	it("refuses to reuse an addon when the cache save boundary is missing", () => {
		const workflow = fixture();
		workflow.jobs.native.steps.splice(3, 1);
		expect(() => nativeWorkflowKey(workflow)).toThrow("Missing native cache save");
	});
});

it("shares unchanged native inputs across unrelated edits and misses on manifests, hooks, bunfig, and build deps", async () => {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "scient-addon-key-"));
	try {
		await $`git -C ${repo} init -q`;
		const baseRootPkg = {
			scripts: {
				prepare: "bun run gen:export-viewer && bun run gen:relay-extension",
				"gen:export-viewer": "bun --cwd=packages/collab-web run gen:export-viewer",
				"gen:relay-extension": "bun --cwd=packages/browser-relay run gen:embedded",
				"build:native": "bun --cwd=packages/natives run build",
				test: "bun test",
			},
			workspaces: { catalog: { "@napi-rs/cli": "3.11.1", oxlint: "1.95.0" } },
			patchedDependencies: { "puppeteer-core@25.18.1": "patches/puppeteer.patch" },
		};
		const baseNativesPkg = {
			version: "19.4.0",
			description: "native bindings",
			napi: { binaryName: "pi_natives" },
			scripts: {
				build: "bun ../../scripts/bazel-natives.ts host --dest native",
				"build:bindings": "bun scripts/build-bindings.ts",
				test: "bun test",
			},
			devDependencies: { "@napi-rs/cli": "catalog:" },
		};
		const baseLock = {
			lockfileVersion: 1,
			packages: {
				"@napi-rs/cli": ["@napi-rs/cli@3.11.1", "", { dependencies: { semver: "^7.8.6" } }, "sha512-aaa"],
				semver: ["semver@7.8.6", "", {}, "sha512-bbb"],
				"puppeteer-core": ["puppeteer-core@25.18.1", "", {}, "sha512-ccc"],
			},
		};
		await Bun.write(path.join(repo, "package.json"), JSON.stringify(baseRootPkg, null, 2));
		await Bun.write(path.join(repo, "packages/natives/package.json"), JSON.stringify(baseNativesPkg, null, 2));
		await Bun.write(path.join(repo, "bun.lock"), JSON.stringify(baseLock, null, 2));
		await Bun.write(path.join(repo, "bunfig.toml"), "[install]\n");
		await Bun.write(path.join(repo, "scripts/finish-native.sh"), "#!/bin/sh\necho v1\n");
		await fs.chmod(path.join(repo, "scripts/finish-native.sh"), 0o755);
		await Bun.write(path.join(repo, "patches/puppeteer.patch"), "diff --git a/a b/a\n");

		async function key() {
			await $`git -C ${repo} add -A`;
			const tree = (await $`git -C ${repo} write-tree`.text()).trim();
			return nativeSourceKey(repo, tree);
		}

		const warm = await key();

		// Unrelated code, downstream packaging scripts, generated declarations, and unrelated bun.lock entries stay warm.
		await Bun.write(path.join(repo, "packages/coding-agent/src/cli.ts"), "different executable");
		await Bun.write(path.join(repo, "packages/natives/scripts/embed-native.ts"), "downstream embed change");
		await Bun.write(path.join(repo, "packages/natives/native/index.d.ts"), "// generated output");
		await Bun.write(path.join(repo, "patches/puppeteer.patch"), "updated unrelated patch");
		await Bun.write(
			path.join(repo, "bun.lock"),
			JSON.stringify(
				{
					...baseLock,
					packages: { ...baseLock.packages, "puppeteer-core": ["puppeteer-core@25.19.0", "", {}, "sha512-ddd"] },
				},
				null,
				2,
			),
		);
		expect(await key()).toBe(warm);

		// Real native inputs and bunfig.toml invalidate the key.
		for (const [file, original] of [
			["crates/natives/src/lib.rs", null],
			["Cargo.lock", null],
			["rust-toolchain.toml", null],
			[".cargo/config.toml", null],
			["packages/natives/scripts/build-bindings.ts", null],
			["packages/natives/scripts/gen-enums.ts", null],
			["scripts/scient/strip-native.ts", null],
			["bunfig.toml", "[install]\n"],
		] as const) {
			const location = path.join(repo, file);
			await Bun.write(location, "changed input");
			expect(await key(), file).not.toBe(warm);
			if (original === null) await fs.unlink(location);
			else await Bun.write(location, original);
			expect(await key(), file).toBe(warm);
		}

		// With a hook the key does not know, every file counts, whatever the command's shell syntax.
		const finish = path.join(repo, "scripts/finish-native.sh");
		for (const command of ["cd scripts && ./finish-native.sh", "bun run finish-native"]) {
			await Bun.write(
				path.join(repo, "package.json"),
				JSON.stringify(
					{
						...baseRootPkg,
						scripts: {
							...baseRootPkg.scripts,
							"postbuild:native": command,
							"finish-native": "./scripts/finish-native.sh",
						},
					},
					null,
					2,
				),
			);
			const hooked = await key();
			expect(hooked, command).not.toBe(warm);
			await Bun.write(finish, "#!/bin/sh\necho v2\n");
			expect(await key(), `${command}: content`).not.toBe(hooked);
			await Bun.write(finish, "#!/bin/sh\necho v1\n");
			expect(await key(), command).toBe(hooked);
			await fs.chmod(finish, 0o644);
			expect(await key(), `${command}: mode`).not.toBe(hooked);
			await fs.chmod(finish, 0o755);
		}
		await Bun.write(path.join(repo, "package.json"), JSON.stringify(baseRootPkg, null, 2));
		expect(await key()).toBe(warm);

		// Native lifecycle hook edits in either manifest invalidate the key.
		await Bun.write(
			path.join(repo, "package.json"),
			JSON.stringify(
				{
					...baseRootPkg,
					scripts: { ...baseRootPkg.scripts, "postbuild:native": "bun scripts/post-native.ts --strict" },
				},
				null,
				2,
			),
		);
		expect(await key(), "root postbuild:native hook").not.toBe(warm);
		await Bun.write(path.join(repo, "package.json"), JSON.stringify(baseRootPkg, null, 2));
		expect(await key()).toBe(warm);

		await Bun.write(
			path.join(repo, "packages/natives/package.json"),
			JSON.stringify(
				{ ...baseNativesPkg, scripts: { ...baseNativesPkg.scripts, postbuild: "echo mutate" } },
				null,
				2,
			),
		);
		expect(await key(), "natives postbuild hook").not.toBe(warm);
		await Bun.write(path.join(repo, "packages/natives/package.json"), JSON.stringify(baseNativesPkg, null, 2));
		expect(await key()).toBe(warm);

		// Stamped package version and resolved @napi-rs/cli closure invalidate the key.
		await Bun.write(
			path.join(repo, "packages/natives/package.json"),
			JSON.stringify({ ...baseNativesPkg, version: "19.5.0" }, null, 2),
		);
		expect(await key(), "natives version").not.toBe(warm);
		await Bun.write(path.join(repo, "packages/natives/package.json"), JSON.stringify(baseNativesPkg, null, 2));
		expect(await key()).toBe(warm);

		await Bun.write(
			path.join(repo, "bun.lock"),
			JSON.stringify(
				{ ...baseLock, packages: { ...baseLock.packages, semver: ["semver@7.9.0", "", {}, "sha512-zzz"] } },
				null,
				2,
			),
		);
		expect(await key(), "@napi-rs/cli transitive dep").not.toBe(warm);
	} finally {
		await fs.rm(repo, { recursive: true, force: true });
	}
	// Each key runs several git commands, which a loaded runner slows down.
}, 20_000);

// If this fails after an alignment, every commit rebuilds the addons: add the new
// command's inputs to `nativeInputs`, then update it in `KNOWN_SCRIPTS`.
it("recognizes this repository's own build scripts, so the cache stays narrow", async () => {
	const root = path.resolve(import.meta.dir, "..", "..");
	const manifest = (file: string) => Bun.file(path.join(root, file)).json();
	expect(hasKnownBuildScripts(await manifest("package.json"), await manifest("packages/natives/package.json"))).toBe(
		true,
	);
});
