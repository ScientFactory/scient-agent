#!/usr/bin/env bun
/**
 * Builds and maintains the shared `omp-test-timings.json` snapshot used by
 * upstream's `scripts/ci-test-ts.ts` to balance chunks across CI shards.
 *
 * Each shard starts from the same restored snapshot and updates only the files
 * it ran; `diff` extracts one shard's fresh observations so merging shards
 * never lets one shard's untouched baseline overwrite another shard's update.
 *
 *   bun scripts/scient/merge-test-timings.ts diff <base-file> <after-file> <delta-file>
 *   bun scripts/scient/merge-test-timings.ts merge <input-dir> <output-file> [--base <base-file>]
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface TimingSnapshot {
	files: Record<string, number>;
	commands: Record<string, number>;
}

const EMPTY_SNAPSHOT: TimingSnapshot = { files: {}, commands: {} };

function validNumbers(value: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (typeof value !== "object" || value === null) return out;
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "number" && Number.isFinite(entry) && entry >= 0) {
			out[key] = entry;
		}
	}
	return out;
}

function sortRecord(record: Record<string, number>): Record<string, number> {
	return Object.fromEntries(
		Object.keys(record)
			.sort()
			.map(key => [key, record[key]]),
	);
}

/** Read a timing JSON file, returning an empty snapshot if missing or invalid. */
export async function readTimingFile(filePath: string): Promise<TimingSnapshot> {
	let parsed: unknown;
	try {
		parsed = await Bun.file(filePath).json();
	} catch {
		return { files: {}, commands: {} };
	}
	if (typeof parsed !== "object" || parsed === null) return { files: {}, commands: {} };
	return {
		files: validNumbers("files" in parsed ? parsed.files : undefined),
		commands: validNumbers("commands" in parsed ? parsed.commands : undefined),
	};
}

function diffRecords(base: Record<string, number>, after: Record<string, number>): Record<string, number> {
	const delta: Record<string, number> = {};
	for (const [key, value] of Object.entries(after)) {
		if (!(key in base) || base[key] !== value) {
			delta[key] = value;
		}
	}
	return sortRecord(delta);
}

/** Return only the entries in `after` that are new or changed relative to `base`. */
export function diffTimingSnapshots(base: TimingSnapshot, after: TimingSnapshot): TimingSnapshot {
	return {
		files: diffRecords(base.files, after.files),
		commands: diffRecords(base.commands, after.commands),
	};
}

async function collectJsonFiles(dir: string): Promise<string[]> {
	let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const found: string[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) found.push(...(await collectJsonFiles(full)));
		else if (entry.isFile() && entry.name.endsWith(".json")) found.push(full);
	}
	return found;
}

/** Overlay every valid timing JSON under `inputDir` onto `base` into one sorted snapshot. */
export async function mergeTimingDir(inputDir: string, base: TimingSnapshot = EMPTY_SNAPSHOT): Promise<TimingSnapshot> {
	const files: Record<string, number> = { ...base.files };
	const commands: Record<string, number> = { ...base.commands };
	for (const jsonPath of await collectJsonFiles(inputDir)) {
		const snapshot = await readTimingFile(jsonPath);
		Object.assign(files, snapshot.files);
		Object.assign(commands, snapshot.commands);
	}
	return {
		files: sortRecord(files),
		commands: sortRecord(commands),
	};
}

if (import.meta.main) {
	const [command, ...rest] = process.argv.slice(2);
	if (command === "diff") {
		const [baseFile, afterFile, deltaFile] = rest;
		if (!baseFile || !afterFile || !deltaFile) {
			console.error("Usage: bun scripts/scient/merge-test-timings.ts diff <base-file> <after-file> <delta-file>");
			process.exit(2);
		}
		const base = await readTimingFile(path.resolve(baseFile));
		const after = await readTimingFile(path.resolve(afterFile));
		const delta = diffTimingSnapshots(base, after);
		await Bun.write(path.resolve(deltaFile), `${JSON.stringify(delta, null, "\t")}\n`);
		console.log(
			`Extracted ${Object.keys(delta.files).length} file and ${Object.keys(delta.commands).length} command timing updates.`,
		);
	} else if (command === "merge") {
		const [inputDir, outputFile, ...flags] = rest;
		let baseFile: string | undefined;
		for (let i = 0; i < flags.length; i++) {
			if (flags[i] === "--base") baseFile = flags[++i];
		}
		if (!inputDir || !outputFile) {
			console.error(
				"Usage: bun scripts/scient/merge-test-timings.ts merge <input-dir> <output-file> [--base <base-file>]",
			);
			process.exit(2);
		}
		const base = baseFile ? await readTimingFile(path.resolve(baseFile)) : EMPTY_SNAPSHOT;
		const merged = await mergeTimingDir(path.resolve(inputDir), base);
		await Bun.write(path.resolve(outputFile), `${JSON.stringify(merged, null, "\t")}\n`);
		console.log(
			`Merged ${Object.keys(merged.files).length} file timings and ${Object.keys(merged.commands).length} command timings into ${outputFile}.`,
		);
	} else {
		console.error("Usage: bun scripts/scient/merge-test-timings.ts <diff|merge> ...");
		process.exit(2);
	}
}
