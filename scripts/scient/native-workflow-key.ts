import { $ } from "bun";

interface WorkflowJob {
	steps: { id?: string; uses?: string; [key: string]: unknown }[];
}

type Workflow = { jobs: { native: WorkflowJob } } & Record<string, unknown>;

// Hash the producer through cache save. Artifact upload and qualification do not change the addon.
export function nativeWorkflowKey({ jobs, ...settings }: Workflow): string {
	const { steps, ...job } = jobs.native;
	const save = steps.findIndex(step => step.id === "save-native" && step.uses?.startsWith("actions/cache/save@"));
	if (save < 0) throw new Error("Missing native cache save");
	return new Bun.CryptoHasher("sha256")
		.update(JSON.stringify({ settings, job, steps: steps.slice(0, save + 1) }))
		.digest("hex");
}

// Tree entries include paths, modes and content IDs. Only committed inputs count,
// even when a build rewrites native/index.d.ts or leaves files under crates/.
const nativeInputs = [
	"crates",
	"Cargo.toml",
	"Cargo.lock",
	"rust-toolchain.toml",
	".cargo",
	".gitattributes",
	"package.json",
	"bun.lock",
	"bunfig.toml",
	"patches",
	"packages/natives/package.json",
	"packages/natives/scripts",
	"packages/natives/native/index.d.ts",
	"packages/natives/native/version-sentinel.js",
	"scripts/bazel-natives.ts",
	"scripts/host-detect.ts",
	"scripts/scient/native-variant.ts",
	"scripts/scient/strip-native.ts",
	"scripts/stamp-native-version.ts",
	"scripts/scient/native-workflow-key.ts",
];

export async function nativeSourceKey(repo: string, tree = "HEAD"): Promise<string> {
	const entries = await $`git -C ${repo} ls-tree --full-tree -z ${tree} -- ${nativeInputs}`.quiet().arrayBuffer();
	return new Bun.CryptoHasher("sha256").update(entries).digest("hex");
}

if (import.meta.main) {
	const workflow = Bun.YAML.parse(await Bun.file(".github/workflows/scient-native.yml").text()) as Workflow;
	console.log(nativeWorkflowKey(workflow), await nativeSourceKey("."));
}
