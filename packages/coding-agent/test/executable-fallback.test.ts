import * as fs from "node:fs";
import * as path from "node:path";
import * as utils from "@oh-my-pi/pi-utils";
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	resolveCliEntryCmd,
	resolveExecutablePath,
	resolveRestartCmd,
	resolveWorkerSpawnCmd,
} from "../src/subprocess/worker-client";

describe("executable fallback on unlinked binary", () => {
	const originalExecPathDesc = Object.getOwnPropertyDescriptor(process, "execPath");
	const originalArgv0Desc = Object.getOwnPropertyDescriptor(process, "argv0");

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalExecPathDesc) {
			Object.defineProperty(process, "execPath", originalExecPathDesc);
		}
		if (originalArgv0Desc) {
			Object.defineProperty(process, "argv0", originalArgv0Desc);
		}
	});

	function setProcessProp(prop: "execPath" | "argv0", value: string): void {
		Object.defineProperty(process, prop, {
			value,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}

	const root = process.platform === "win32" ? "C:" : "";
	const running = `${root}/opt/Cellar/omp/18.1.8/bin/scient-agent`;
	const launcher = `${root}/opt/bin/scient-agent`;
	const fromPath = `${root}/usr/local/bin/scient-agent`;
	const custom = `${root}/usr/local/bin/my-omp`;

	function stubLaunch(argv0: string, executable: string[], commands: Record<string, string> = {}, compiled = true) {
		setProcessProp("execPath", running);
		setProcessProp("argv0", argv0);
		vi.spyOn(utils, "isCompiledBinary").mockReturnValue(compiled);
		vi.spyOn(utils, "isExecutable").mockImplementation(file => executable.includes(file));
		return vi.spyOn(utils, "$which").mockImplementation(name => commands[name] ?? null);
	}

	it.each<[string, string, string[], Record<string, string>, string]>([
		["healthy binary", "scient-agent", [running], {}, running],
		["absolute launcher", launcher, [launcher, fromPath], { "scient-agent": fromPath }, launcher],
		["non-executable launcher", launcher, [fromPath], { "scient-agent": fromPath }, fromPath],
		["generic PATH fallback", "scient-agent", [fromPath], { "scient-agent": fromPath }, fromPath],
		["custom launch name", "my-omp", [custom], { "my-omp": custom }, custom],
		["no fallback candidate", "scient-agent", [], {}, running],
	])("selects the entry point and worker binary for %s", (_case, argv0, executable, commands, expected) => {
		const which = stubLaunch(argv0, executable, commands);
		expect(resolveCliEntryCmd()).toEqual([expected]);
		expect(resolveWorkerSpawnCmd("__omp_worker_test")).toEqual({ cmd: [expected, "__omp_worker_test"] });
		if (executable.includes(running)) expect(which).not.toHaveBeenCalled();
	});

	it("does not resolve a relative argv0 against the current directory", () => {
		stubLaunch("./scient-agent", [path.resolve("./scient-agent")]);
		expect(resolveExecutablePath()).toBe(running);
	});

	it("does not look up a Windows drive-relative argv0 as a bare command", () => {
		const which = stubLaunch("C:scient-agent", []);
		expect(resolveExecutablePath()).toBe(running);
		expect(which.mock.calls.map(([name]) => name)).toEqual(["scient-agent"]);
	});

	it("does not perform fallback lookup for a noncompiled process", () => {
		const which = stubLaunch("scient-agent", [], { "scient-agent": fromPath }, false);
		expect(resolveExecutablePath()).toBe(running);
		expect(which).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "linux")(
		"spawns a sameBuild worker from the running build, not the one renamed over the binary",
		() => {
			using dir = utils.TempDir.createSync("@omp-worker-running-build-");
			const omp = path.join(dir.path(), "scient-agent");
			const upgrade = path.join(dir.path(), "omp.new");
			// A private copy of this runtime stands in for the running compiled omp.
			fs.copyFileSync(process.execPath, omp);
			fs.writeFileSync(upgrade, "#!/bin/sh\necho installed build\n", { mode: 0o755 });
			const probe = `import { resolveWorkerSpawnCmd } from ${JSON.stringify(path.join(import.meta.dir, "../src/subprocess/worker-client"))};
const [intact] = resolveWorkerSpawnCmd("__omp_worker_probe", { sameBuild: true }).cmd;
console.log("intact:" + (intact === process.execPath));
require("node:fs").renameSync(${JSON.stringify(upgrade)}, ${JSON.stringify(omp)});
const [exe] = resolveWorkerSpawnCmd("__omp_worker_probe", { sameBuild: true }).cmd;
process.stdout.write(Bun.spawnSync([exe, "-e", "console.log('running build')"]).stdout);`;
			const result = Bun.spawnSync([omp, "-e", probe], { env: { ...Bun.env, PI_COMPILED: "1" } });
			expect(result.stdout.toString().trim().split("\n")).toEqual(["intact:true", "running build"]);
		},
		30_000,
	);

	it.skipIf(process.platform === "win32")(
		"restarts through the upgraded launcher when the old keg is still installed",
		() => {
			stubLaunch("scient-agent", [running, launcher], { "scient-agent": launcher });
			expect(resolveRestartCmd()).toEqual([launcher]);
			expect(resolveCliEntryCmd()).toEqual([running]);
			expect(resolveWorkerSpawnCmd("__omp_worker_test")).toEqual({ cmd: [running, "__omp_worker_test"] });
		},
	);

	it("restarts a build started by path as itself, not as another Scient Agent on PATH", () => {
		stubLaunch(running, [running, launcher], { "scient-agent": launcher });
		expect(resolveRestartCmd()).toEqual([running]);
	});

	it.skipIf(process.platform === "win32")(
		"restarts through the stable launcher, not the versioned build it resolves to",
		() => {
			using dir = utils.TempDir.createSync("@omp-versioned-launcher-");
			const build = path.join(dir.path(), "installs", "19.4.2", "scient-agent");
			const latest = path.join(dir.path(), "installs", "latest");
			fs.mkdirSync(path.dirname(build), { recursive: true });
			fs.writeFileSync(build, "", { mode: 0o755 });
			fs.symlinkSync("19.4.2", latest);
			const onPath = path.join(latest, "scient-agent");
			setProcessProp("execPath", build);
			setProcessProp("argv0", "scient-agent");
			vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
			vi.spyOn(utils, "$which").mockImplementation(name => (name === "scient-agent" ? onPath : null));
			expect(resolveRestartCmd()).toEqual([onPath]);
		},
	);

	// cmd.exe runs `omp` from the current directory before PATH and passes argv0 as typed, so on
	// Windows a bare argv0 cannot say which copy is running.
	it.skipIf(process.platform !== "win32")("restarts a bare-named Windows launch as itself", () => {
		stubLaunch("scient-agent", [running, launcher], { "scient-agent": launcher });
		expect(resolveRestartCmd()).toEqual([running]);
	});
});
