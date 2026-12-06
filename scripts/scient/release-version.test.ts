import { describe, expect, it } from "bun:test";
import {
	EXPECTED_NATIVE_JOBS,
	nativeBuildRefusal,
	nextVersions,
	releaseRefusal,
	releaseVersion,
	stampedManifest,
} from "./release-version";

describe("release version", () => {
	it("follows the latest published release by one patch, minor or major step", () => {
		expect(nextVersions("0.1.9")).toEqual(["0.1.10", "0.2.0", "1.0.0"]);
		for (const version of ["0.1.9", "0.2.0", "1.0.0"]) {
			expect(releaseRefusal(version, { latestPublished: "v0.1.8", tagExists: false })).toBeUndefined();
		}
	});

	it("refuses to skip a number, repeat one or go back", () => {
		for (const version of ["0.1.10", "0.3.0", "0.1.8", "0.1.7"]) {
			expect(releaseRefusal(version, { latestPublished: "v0.1.8", tagExists: false })).toContain(
				"next release is 0.1.9",
			);
		}
	});

	it("reuses a version whose earlier run failed or was never published, but never a tagged one", () => {
		expect(releaseRefusal("0.1.9", { latestPublished: "v0.1.8", tagExists: false })).toBeUndefined();
		expect(releaseRefusal("0.1.8", { latestPublished: "v0.1.8", tagExists: true })).toContain("tagged already");
		// A tag on the next version with no published release was pushed by hand; the run says to delete it.
		expect(releaseRefusal("0.1.9", { latestPublished: "v0.1.8", tagExists: true })).toContain("delete that tag");
	});

	it("allows any version before the first published release, and refuses one that is not x.y.z", () => {
		expect(releaseRefusal("0.1.0", { latestPublished: null, tagExists: false })).toBeUndefined();
		expect(releaseRefusal("0.1.9-beta", { latestPublished: "v0.1.8", tagExists: false })).toContain("not x.y.z");
	});

	it("releases the version it was given, or else the next patch", () => {
		expect(releaseVersion("0.2.0", "v0.1.8")).toBe("0.2.0");
		expect(releaseVersion(" v0.2.0 ", "v0.1.8")).toBe("0.2.0");
		expect(releaseVersion("", "v0.1.8")).toBe("0.1.9");
		expect(releaseVersion("0.1.0", null)).toBe("0.1.0");
		// Before the first published release there is no next patch to take.
		expect(releaseVersion("", null)).toBeUndefined();
	});

	it("stamps only the product version, keeping scient.json's layout", () => {
		const manifest = `${JSON.stringify(
			{ name: "scient-agent", version: "0.1.8", upstream: { name: "oh-my-pi", version: "18.18.6", commit: "c" } },
			null,
			"\t",
		)}\n`;
		const stamped = stampedManifest(manifest, "0.1.9");
		expect(JSON.parse(stamped)).toEqual({ ...JSON.parse(manifest), version: "0.1.9" });
		expect(stamped).toBe(manifest.replace('"version": "0.1.8"', '"version": "0.1.9"'));
	});
});

describe("the wait for the push run's native builds", () => {
	const run = { status: "in_progress", url: "https://github.com/o/r/actions/runs/1" };
	const job = (name: string, status: string) => ({ name, status });
	const allNativeCompleted = Array.from({ length: EXPECTED_NATIVE_JOBS }, (_, index) =>
		job(`target-${index} / Native addon`, "completed"),
	);

	it("refuses while a native job is going, none has started, or fewer than all six have appeared", () => {
		const jobs = [
			job("Linux x64 native addons / Native addon", "completed"),
			job("platforms / Native addon", "in_progress"),
		];
		expect(nativeBuildRefusal(run, jobs)).toContain("still building native addons");
		expect(nativeBuildRefusal(run, [job("Linux x64 native addons / Native addon", "completed")])).toContain(
			"still building native addons",
		);
		expect(
			nativeBuildRefusal({ ...run, status: "queued" }, [job("Check the release version", "completed")]),
		).toContain("still building native addons");
	});

	it("allows a release once all six native jobs finished, whatever else the run is doing", () => {
		const jobs = [...allNativeCompleted, job("Test shard", "in_progress")];
		expect(nativeBuildRefusal(run, jobs)).toBeUndefined();
		expect(nativeBuildRefusal({ ...run, status: "completed" }, [])).toBeUndefined();
	});
});
