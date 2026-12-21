import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { diffTimingSnapshots, mergeTimingDir } from "./merge-test-timings";

const repo = path.resolve(import.meta.dir, "../..");

let temp: string;
beforeEach(async () => {
	temp = await fs.mkdtemp(path.join(os.tmpdir(), "scient-timings-"));
});
afterEach(async () => {
	await fs.rm(temp, { recursive: true, force: true });
});

describe("mergeTimingDir and diffTimingSnapshots", () => {
	it("extracts per-shard updates without letting untouched baseline entries overwrite fresher shards", async () => {
		const base = {
			files: {
				"packages/coding-agent/test/a.test.ts": 10,
				"packages/coding-agent/test/b.test.ts": 20,
				"packages/coding-agent/test/c.test.ts": 30,
			},
			commands: { "packages/ai": 5, "packages/utils": 4 },
		};
		// Shard 1 ran `a` (updated to 12) and kept stale `b: 20`; shard 2 ran `b` (updated to 25) and kept stale `a: 10`.
		const shard1After = {
			files: { ...base.files, "packages/coding-agent/test/a.test.ts": 12 },
			commands: { ...base.commands, "packages/ai": 6 },
		};
		const shard2After = {
			files: {
				...base.files,
				"packages/coding-agent/test/b.test.ts": 25,
				"packages/coding-agent/test/new.test.ts": 2,
			},
			commands: base.commands,
		};

		const delta1 = diffTimingSnapshots(base, shard1After);
		const delta2 = diffTimingSnapshots(base, shard2After);
		expect(delta1).toEqual({
			files: { "packages/coding-agent/test/a.test.ts": 12 },
			commands: { "packages/ai": 6 },
		});
		expect(delta2).toEqual({
			files: { "packages/coding-agent/test/b.test.ts": 25, "packages/coding-agent/test/new.test.ts": 2 },
			commands: {},
		});

		await Bun.write(path.join(temp, "shard-1/delta.json"), JSON.stringify(delta1));
		await Bun.write(path.join(temp, "shard-2/delta.json"), JSON.stringify(delta2));
		expect(await mergeTimingDir(temp, base)).toEqual({
			files: {
				"packages/coding-agent/test/a.test.ts": 12,
				"packages/coding-agent/test/b.test.ts": 25,
				"packages/coding-agent/test/c.test.ts": 30,
				"packages/coding-agent/test/new.test.ts": 2,
			},
			commands: {
				"packages/ai": 6,
				"packages/utils": 4,
			},
		});
	});

	it("ignores malformed files and invalid timing values and sorts keys deterministically", async () => {
		await Bun.write(
			path.join(temp, "shard-2/omp-test-timings.json"),
			JSON.stringify({
				files: {
					"packages/coding-agent/test/z.test.ts": 12.5,
					"packages/coding-agent/test/bad-neg.test.ts": -1,
					"packages/coding-agent/test/bad-str.test.ts": "fast",
				},
				commands: { "packages/utils": 3.2 },
			}),
		);
		await Bun.write(
			path.join(temp, "shard-1/omp-test-timings.json"),
			JSON.stringify({
				files: { "packages/coding-agent/test/a.test.ts": 4.1 },
				commands: { "packages/ai": 8.9 },
			}),
		);
		await Bun.write(path.join(temp, "shard-broken/omp-test-timings.json"), "{not-json");

		const merged = await mergeTimingDir(temp);
		expect(merged).toEqual({
			files: {
				"packages/coding-agent/test/a.test.ts": 4.1,
				"packages/coding-agent/test/z.test.ts": 12.5,
			},
			commands: {
				"packages/ai": 8.9,
				"packages/utils": 3.2,
			},
		});
		expect(Object.keys(merged.files)).toEqual([
			"packages/coding-agent/test/a.test.ts",
			"packages/coding-agent/test/z.test.ts",
		]);
		expect(Object.keys(merged.commands)).toEqual(["packages/ai", "packages/utils"]);
	});

	it("keeps coding-agent-native shards disjoint and identical to the unsharded file set when all shards share one snapshot", async () => {
		const unshardedOut = await $`bun scripts/ci-test-ts.ts coding-agent-native --dry-run`
			.cwd(repo)
			.env({ ...process.env, OMP_TEST_SHARD: "" })
			.quiet()
			.text();
		const expected = new Set([...unshardedOut.matchAll(/test\/[^\s']+\.test\.[cm]?[jt]sx?/g)].map(m => m[0]));
		expect(expected.size).toBeGreaterThan(100);

		const seen = new Map<string, string>();
		for (const shard of ["1/3", "2/3", "3/3"]) {
			const out = await $`bun scripts/ci-test-ts.ts coding-agent-native --dry-run`
				.cwd(repo)
				.env({ ...process.env, OMP_TEST_SHARD: shard })
				.quiet()
				.text();
			const matches = [...out.matchAll(/test\/[^\s']+\.test\.[cm]?[jt]sx?/g)].map(m => m[0]);
			expect(matches.length).toBeGreaterThan(0);
			for (const file of matches) {
				expect(seen.has(file), `${file} duplicated across shards ${seen.get(file)} and ${shard}`).toBe(false);
				seen.set(file, shard);
			}
		}
		expect([...seen.keys()].sort()).toEqual([...expected].sort());
	});
});
