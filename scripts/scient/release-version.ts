#!/usr/bin/env bun
/**
 * Picks the version a release run builds and checks that it may be released
 * now. As in Scient Desktop's release, the version is the run's input, not a
 * commit: a run given no version releases the next patch after the latest
 * published release. A version is used up when its release is published, not
 * when a build of it is drafted or fails: it must come right after the latest
 * published release, and no tag may carry it yet (publishing a draft creates
 * its tag). An unpublished draft holds no tag, so the next release run of the
 * same version replaces it.
 *
 *   GITHUB_REPOSITORY=ScientFactory/scient-agent RELEASE_VERSION=0.2.0 bun scripts/scient/release-version.ts
 *
 * Prints the version and writes `version=<version>` to `$GITHUB_OUTPUT` when it
 * is set; exits 1 with the reason when the version may not be released. It also
 * refuses while the push run for the same commit is still building native
 * addons: that run saves them for this one to restore, and a release started
 * first would build them again (about an hour), unless `SKIP_PUSH_WAIT=true`.
 *
 *   bun scripts/scient/release-version.ts --stamp 0.2.0
 *
 * Writes the version into this checkout's `scient.json`, so the executable
 * built next reports it. A release run stamps each build; nothing commits it.
 */
import { appendFileSync } from "node:fs";
import * as path from "node:path";
import { $ } from "bun";

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** The versions that may follow `latest`: its next patch, minor and major release. */
export function nextVersions(latest: string): string[] {
	const match = VERSION.exec(latest);
	if (!match) throw new Error(`${latest} is not a version (x.y.z)`);
	const [major, minor, patch] = match.slice(1).map(Number);
	return [`${major}.${minor}.${patch + 1}`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`];
}

/**
 * The version a release run builds: the one it was given, or the next patch after
 * `latestPublished` (a tag such as `v0.1.8`). Undefined when neither exists.
 */
export function releaseVersion(requested: string, latestPublished: string | null): string | undefined {
	const version = requested.trim().replace(/^v/, "");
	if (version) return version;
	return latestPublished === null ? undefined : nextVersions(latestPublished.replace(/^v/, ""))[0];
}

export interface ReleaseState {
	/** The latest published release's tag (`v0.1.8`), or null before the first one. */
	latestPublished: string | null;
	/** Whether a tag `v<version>` exists already. */
	tagExists: boolean;
}

/** Why `version` may not be released in `state`, or undefined when it may. */
export function releaseRefusal(version: string, state: ReleaseState): string | undefined {
	if (!VERSION.test(version)) return `The version ${version} is not x.y.z.`;
	const latest = state.latestPublished?.replace(/^v/, "") ?? null;
	const next = latest === null ? null : nextVersions(latest);
	if (state.tagExists) {
		// Only publishing tags a version now, so a tag on the next version with no published
		// release was made another way (a pushed tag, as releases were once made).
		if (next?.includes(version)) {
			return `v${version} is tagged, but no release of it is published. A release run never tags; delete that tag, then run the release again.`;
		}
		return `v${version} is tagged already, and a tagged version is never released again. Release the version after the latest published release.`;
	}
	if (next === null || next.includes(version)) return undefined;
	return `The latest published release is v${latest}, so the next release is ${next.join(", ")} (patch, minor or major), not ${version}.`;
}

/** A job of the push run for the commit being released. */
export interface RunJob {
	name: string;
	status: string;
}

/** Number of native addon jobs a push to main runs (linux-x64 plus the five platforms matrix targets). */
export const EXPECTED_NATIVE_JOBS = 6;

/**
 * Why a release must wait for `run`, the push run for its commit, or undefined when all native builds of it are
 * finished. The native jobs are the callee job `Native addon` of each platform. Requiring all six keeps a fast
 * Linux cache hit from clearing the gate before the nested `platforms` reusable-workflow jobs appear in the API.
 */
export function nativeBuildRefusal(run: { status: string; url: string }, jobs: RunJob[]): string | undefined {
	if (run.status === "completed") return undefined;
	const native = jobs.filter(job => job.name.endsWith("Native addon"));
	const building = native.filter(job => job.status !== "completed");
	if (native.length >= EXPECTED_NATIVE_JOBS && building.length === 0) return undefined;
	return `The push run for this commit is still building native addons (${run.url}). A release started now builds them again, about an hour. Run it again once the native jobs finish, or set skip-push-wait.`;
}

/** `scient.json`'s text with `version` as the product version, its layout unchanged. */
export function stampedManifest(manifest: string, version: string): string {
	const scient = JSON.parse(manifest) as { version: string };
	scient.version = version;
	return `${JSON.stringify(scient, null, "\t")}\n`;
}

/** `gh` output, or null when GitHub answers 404; any other failure throws, so the check fails closed. */
async function ghOrNotFound(args: string[]): Promise<string | null> {
	const result = await $`gh ${args}`.nothrow().quiet();
	if (result.exitCode === 0) return result.text().trim();
	const stderr = result.stderr.toString();
	if (stderr.includes("HTTP 404")) return null;
	throw new Error(`gh ${args.join(" ")} failed: ${stderr.trim()}`);
}

/** The push run's refusal, if the push run for `sha` is still building native addons. */
async function pushRunRefusal(repo: string, sha: string): Promise<string | undefined> {
	const runs = await ghOrNotFound([
		"api",
		`repos/${repo}/actions/runs?head_sha=${sha}&event=push`,
		"--jq",
		'.workflow_runs[] | select(.path == ".github/workflows/scient.yml") | {id, status, url: .html_url}',
	]);
	for (const line of (runs ?? "").split("\n").filter(Boolean)) {
		const run = JSON.parse(line) as { id: number; status: string; url: string };
		if (run.status === "completed") continue;
		const jobs = await ghOrNotFound([
			"api",
			"--paginate",
			`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`,
			"--jq",
			".jobs[] | {name, status}",
		]);
		const refusal = nativeBuildRefusal(
			run,
			(jobs ?? "")
				.split("\n")
				.filter(Boolean)
				.map(job => JSON.parse(job) as RunJob),
		);
		if (refusal) return refusal;
	}
	return undefined;
}

async function stamp(version: string | undefined): Promise<void> {
	if (!version || !VERSION.test(version)) {
		console.error(`--stamp needs a version (x.y.z), not ${version ?? "nothing"}.`);
		process.exit(2);
	}
	const file = path.resolve(import.meta.dir, "..", "..", "scient.json");
	await Bun.write(file, stampedManifest(await Bun.file(file).text(), version));
	console.log(`scient.json now reports ${version}.`);
}

async function check(): Promise<void> {
	const repo = process.env.GITHUB_REPOSITORY;
	if (!repo) {
		console.error("GITHUB_REPOSITORY is not set.");
		process.exit(2);
	}
	const latestPublished = await ghOrNotFound(["api", `repos/${repo}/releases/latest`, "--jq", ".tag_name"]);
	const version = releaseVersion(process.env.RELEASE_VERSION ?? "", latestPublished);
	if (version === undefined) {
		console.log("::error::No release is published yet, so give the run the first version to release.");
		process.exitCode = 1;
		return;
	}
	const tagExists = (await ghOrNotFound(["api", `repos/${repo}/git/ref/tags/v${version}`, "--jq", ".ref"])) !== null;
	const refusal = releaseRefusal(version, { latestPublished, tagExists });
	if (refusal) {
		console.log(`::error::${refusal}`);
		process.exitCode = 1;
		return;
	}
	const sha = process.env.GITHUB_SHA;
	if (sha && process.env.SKIP_PUSH_WAIT !== "true") {
		const wait = await pushRunRefusal(repo, sha);
		if (wait) {
			console.log(`::error::${wait}`);
			process.exitCode = 1;
			return;
		}
	}
	console.log(`Releasing ${version}; the latest published release is ${latestPublished ?? "none"}.`);
	const output = process.env.GITHUB_OUTPUT;
	if (output) appendFileSync(output, `version=${version}\n`);
}

if (import.meta.main) {
	const [flag, value] = process.argv.slice(2);
	if (flag === "--stamp") await stamp(value);
	else await check();
}
