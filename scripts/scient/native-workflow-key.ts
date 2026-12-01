import { $ } from "bun";

/** Bump when the key format or input selection semantics change. */
const NATIVE_KEY_SCHEMA_VERSION = 5;

interface WorkflowStep {
	id?: string;
	name?: string;
	uses?: string;
	run?: string;
	[key: string]: unknown;
}

interface WorkflowJob {
	env?: Record<string, unknown>;
	strategy?: unknown;
	steps: WorkflowStep[];
	[key: string]: unknown;
}

type Workflow = {
	defaults?: unknown;
	env?: Record<string, unknown>;
	jobs: { native: WorkflowJob };
} & Record<string, unknown>;

/**
 * Hash the build-affecting portion of `scient-native.yml`: job/workflow settings
 * plus the steps from cache-miss tool installation through cache save.
 * Checkout, Bun executable cache workarounds, host checks and artifact upload do
 * not change the compiled `.node` or generated `index.d.ts` bytes.
 */
export function nativeWorkflowKey({ defaults, env, jobs }: Workflow): string {
	const { steps, ...job } = jobs.native;
	const save = steps.findIndex(step => step.id === "save-native" && step.uses?.startsWith("actions/cache/save@"));
	if (save < 0) throw new Error("Missing native cache save");
	const restore = steps.findIndex(
		step => step.id === "native-cache" && step.uses?.startsWith("actions/cache/restore@"),
	);
	// When no explicit restore marker exists (e.g. minimal fixtures), hash from the first step through save.
	const buildSteps = restore >= 0 ? steps.slice(restore + 1, save + 1) : steps.slice(0, save + 1);
	return new Bun.CryptoHasher("sha256")
		.update(
			JSON.stringify({
				schema: NATIVE_KEY_SCHEMA_VERSION,
				defaults,
				env,
				job: { env: job.env, strategy: job.strategy },
				steps: buildSteps,
			}),
		)
		.digest("hex");
}

// Tree entries include paths, modes and content IDs. Full build manifests and
// `bunfig.toml` are hashed so lifecycle hooks (`prebuild:native`, `postbuild`,
// etc.) and Bun config changes always invalidate the cache, while generated
// outputs (`packages/natives/native/index.d.ts`), downstream packaging scripts
// (`embed-native.ts`), and unrelated `bun.lock` entries stay out.
const nativeInputs = [
	"crates",
	"Cargo.toml",
	"Cargo.lock",
	"rust-toolchain.toml",
	"bunfig.toml",
	"package.json",
	"packages/natives/package.json",
	".cargo",
	".gitattributes",
	"packages/natives/scripts/build-bindings.ts",
	"packages/natives/scripts/gen-enums.ts",
	"packages/natives/native/version-sentinel.js",
	"scripts/bazel-natives.ts",
	"scripts/host-detect.ts",
	"scripts/scient/native-variant.ts",
	"scripts/scient/strip-native.ts",
	"scripts/stamp-native-version.ts",
];

/**
 * The package scripts that `bun install` and `bun run build:native` run today.
 * `nativeInputs` covers what the build commands read; the `prepare` ones write
 * only web and browser files. The key does not interpret commands: if one of
 * these changes, or a `pre`/`post` hook appears, it covers the whole tree until
 * the new command's inputs are added above and the command is updated here.
 */
const KNOWN_SCRIPTS = {
	"package.json": {
		prepare: "bun run gen:export-viewer && bun run gen:relay-extension",
		"gen:export-viewer": "bun --cwd=packages/collab-web run gen:export-viewer",
		"gen:relay-extension": "bun --cwd=packages/browser-relay run gen:embedded",
		"build:native": "bun --cwd=packages/natives run build",
	},
	"packages/natives/package.json": {
		build: "bun ../../scripts/bazel-natives.ts host --dest native",
		"build:bindings": "bun scripts/build-bindings.ts",
	},
} satisfies Record<string, Record<string, string>>;

/** Whether a manifest runs exactly the known scripts during an install or native build. */
function runsKnownScripts(manifest: PackageManifest | null, known: Record<string, string>): boolean {
	if (!manifest) return false;
	const names = [...Object.keys(known), "install"].flatMap(name => [`pre${name}`, name, `post${name}`]);
	return names.every(name => manifest.scripts?.[name] === known[name]);
}

/** Whether the native build still runs only the commands `nativeInputs` was written for. */
export function hasKnownBuildScripts(root: PackageManifest | null, natives: PackageManifest | null): boolean {
	return (
		runsKnownScripts(root, KNOWN_SCRIPTS["package.json"]) &&
		runsKnownScripts(natives, KNOWN_SCRIPTS["packages/natives/package.json"])
	);
}

async function gitShowText(repo: string, tree: string, file: string): Promise<string | null> {
	const result = await $`git -C ${repo} show ${`${tree}:${file}`}`.quiet().nothrow();
	return result.exitCode === 0 ? result.text() : null;
}

interface PackageManifest {
	scripts?: Record<string, unknown>;
	dependencies?: Record<string, unknown>;
	devDependencies?: Record<string, unknown>;
	optionalDependencies?: Record<string, unknown>;
	patchedDependencies?: Record<string, string>;
}

function parseManifest(text: string | null): PackageManifest | null {
	if (text === null) return null;
	try {
		return JSON.parse(text) as PackageManifest;
	} catch {
		return null;
	}
}

interface LockPackageMeta {
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
}

/**
 * Extract the deterministic resolved closure of native build dependencies
 * (`@napi-rs/cli` plus every dependency declared by `packages/natives/package.json`)
 * from `bun.lock`, so unrelated JS dependency updates do not invalidate the
 * native addon cache. Falls back to raw bytes if unparseable.
 */
function extractNapiLockSlice(
	lockText: string,
	seeds: readonly string[],
): { resolved: Record<string, unknown>; names: string[] } | { raw: string } {
	try {
		const parsed = Bun.JSON5.parse(lockText) as {
			lockfileVersion?: unknown;
			packages?: Record<string, unknown>;
			overrides?: Record<string, unknown>;
		};
		const packages = parsed.packages;
		if (!packages || typeof packages !== "object") return { raw: lockText };
		const visited = new Set<string>();
		const queue = [...new Set(["@napi-rs/cli", ...seeds])];
		const resolved: Record<string, unknown> = {};
		while (queue.length > 0) {
			const name = queue.shift()!;
			if (visited.has(name)) continue;
			visited.add(name);
			const entry = packages[name];
			if (entry !== undefined) {
				resolved[name] = entry;
				const meta = Array.isArray(entry) ? (entry[2] as LockPackageMeta | undefined) : undefined;
				for (const depMap of [meta?.dependencies, meta?.optionalDependencies]) {
					if (!depMap || typeof depMap !== "object") continue;
					for (const dep of Object.keys(depMap)) {
						// Check scoped override key `<parent>/<dep>` first, then top-level `<dep>`.
						const scoped = `${name}/${dep}`;
						if (scoped in packages && !visited.has(scoped)) queue.push(scoped);
						if (dep in packages && !visited.has(dep)) queue.push(dep);
					}
				}
			}
			// Include any direct scoped sub-entries under this package (e.g. `@napi-rs/cli/typescript`).
			const prefix = `${name}/`;
			for (const key of Object.keys(packages)) {
				if (key.startsWith(prefix) && !visited.has(key)) queue.push(key);
			}
		}
		const sorted = Object.fromEntries(
			Object.keys(resolved)
				.sort()
				.map(key => [key, resolved[key]]),
		);
		return { resolved: sorted, names: [...visited].sort() };
	} catch {
		return { raw: lockText };
	}
}

export async function nativeSourceKey(repo: string, tree = "HEAD"): Promise<string> {
	const [rootPkgText, nativesPkgText, bunLockText] = await Promise.all([
		gitShowText(repo, tree, "package.json"),
		gitShowText(repo, tree, "packages/natives/package.json"),
		gitShowText(repo, tree, "bun.lock"),
	]);

	const rootPkg = parseManifest(rootPkgText);
	const nativesPkg = parseManifest(nativesPkgText);
	// No paths means the whole tree.
	const inputs = hasKnownBuildScripts(rootPkg, nativesPkg) ? nativeInputs : [];
	const entries = await $`git -C ${repo} ls-tree --full-tree -z ${tree} -- ${inputs}`.quiet().arrayBuffer();

	const nativeDepSeeds = [
		...Object.keys(nativesPkg?.dependencies ?? {}),
		...Object.keys(nativesPkg?.devDependencies ?? {}),
		...Object.keys(nativesPkg?.optionalDependencies ?? {}),
	];
	const lockSlice = bunLockText !== null ? extractNapiLockSlice(bunLockText, nativeDepSeeds) : null;

	const relevantPatches: Record<string, string | null> = {};
	if (rootPkg?.patchedDependencies) {
		const closureNames = new Set(lockSlice && "names" in lockSlice ? lockSlice.names : ["@napi-rs/cli"]);
		const matchedPatches: Record<string, string> = {};
		for (const [spec, patchPath] of Object.entries(rootPkg.patchedDependencies)) {
			const pkgName = spec.startsWith("@")
				? spec.slice(0, spec.indexOf("@", 1) > 0 ? spec.indexOf("@", 1) : spec.length)
				: spec.split("@")[0];
			if (closureNames.has(pkgName)) matchedPatches[spec] = patchPath;
		}
		for (const [spec, patchPath] of Object.entries(matchedPatches).sort(([a], [b]) => a.localeCompare(b))) {
			relevantPatches[spec] = await gitShowText(repo, tree, patchPath);
		}
	}

	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(entries);
	hasher.update(
		JSON.stringify({
			schema: NATIVE_KEY_SCHEMA_VERSION,
			lockSlice,
			relevantPatches,
		}),
	);
	return hasher.digest("hex");
}

if (import.meta.main) {
	const workflow = Bun.YAML.parse(await Bun.file(".github/workflows/scient-native.yml").text()) as Workflow;
	console.log(nativeWorkflowKey(workflow), await nativeSourceKey("."));
}
