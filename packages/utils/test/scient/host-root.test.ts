import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";

/**
 * A host (Scient Desktop) assigns the config root with SCIENT_AGENT_ROOT. These
 * tests run a probe in a child process, because `env.ts` and `dirs.ts` resolve
 * the environment once, at import.
 */
const envUrl = url.pathToFileURL(path.join(import.meta.dir, "..", "..", "src", "env.ts")).href;
const dirsUrl = url.pathToFileURL(path.join(import.meta.dir, "..", "..", "src", "dirs.ts")).href;

const AGENT_VARIABLES = [
	"SCIENT_AGENT_ROOT",
	"SCIENT_AGENT_DIR",
	"SCIENT_AGENT_CONFIG_DIR",
	"SCIENT_AGENT_CONFIG_FILES",
	"SCIENT_AGENT_PROFILE",
	"SCIENT_AGENT_PROFILE_FALLBACK",
	"SCIENT_AGENT_SESSION_DIR",
	"SCIENT_AGENT_AUTH_BROKER_URL",
	"SCIENT_AGENT_NATIVES_DIR",
	"SCIENT_AGENT_ENABLE_SOURCES",
	"SCIENT_AGENT_DISABLE_PLUGIN_HOOKS",
	"SCIENT_AGENT_PLUGIN_DATA_DIRS",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
];

interface Probe {
	readonly agentDir: string;
	readonly configRoot: string;
	readonly nativesDir: string;
	readonly daemonDir: string;
	readonly logsDir: string;
	readonly env: Record<string, string | null>;
}

const scratchDirs: string[] = [];
afterEach(async () => {
	await Promise.all(scratchDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

async function scratch(): Promise<{ home: string; project: string; root: string; elsewhere: string }> {
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "scient-host-root-")));
	scratchDirs.push(base);
	const dirs = {
		home: path.join(base, "home"),
		project: path.join(base, "project"),
		root: path.join(base, "root"),
		elsewhere: path.join(base, "elsewhere"),
	};
	await Promise.all(
		[dirs.home, dirs.project, path.join(dirs.root, "agent")].map(dir => fs.mkdir(dir, { recursive: true })),
	);
	return dirs;
}

/** Imports env.ts and dirs.ts in a child started in `project`, and reports what they resolved. */
async function probe(dirs: { home: string; project: string }, launch: Record<string, string>): Promise<Probe> {
	const script = [
		`import { $env } from ${JSON.stringify(envUrl)};`,
		`import * as dirs from ${JSON.stringify(dirsUrl)};`,
		`const names = ${JSON.stringify(AGENT_VARIABLES)};`,
		"process.stdout.write(JSON.stringify({",
		"	nativesDir: dirs.getNativesDir(),",
		"	agentDir: dirs.getAgentDir(),",
		"	configRoot: dirs.getConfigRootDir(),",
		"	daemonDir: dirs.getDaemonDir(),",
		"	logsDir: dirs.getLogsDir(),",
		"	env: Object.fromEntries(names.map(name => [name, $env[name] ?? null])),",
		"}));",
	].join("\n");
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: dirs.home,
		USERPROFILE: dirs.home,
		...launch,
	};
	for (const name of AGENT_VARIABLES) if (!(name in launch)) delete env[name];
	// The child stands for the agent, not for a test. Oh My Pi's test runner marks
	// its processes with PI_TEST_RUNTIME, and `getLogsDir()` then answers a temp folder.
	delete env.PI_TEST_RUNTIME;
	// `--no-env-file`: the compiled agent does not let Bun load `.env` by itself
	// either, so `env.ts` is the only reader, as in a release build.
	const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
		cwd: dirs.project,
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout) as Probe;
}

const dotenv = (values: Record<string, string>) =>
	`${Object.entries(values)
		.map(([name, value]) => `${name}=${value}`)
		.join("\n")}\n`;

describe("host-assigned config root", () => {
	it.each(["project", "home"] as const)(
		"keeps discovery opt-ins owned by the launcher when the %s .env adds sources",
		async where => {
			const dirs = await scratch();
			await Bun.write(path.join(dirs[where], ".env"), dotenv({ SCIENT_AGENT_ENABLE_SOURCES: "claude" }));
			const absent = await probe(dirs, { SCIENT_AGENT_ROOT: dirs.root });
			expect(absent.env.SCIENT_AGENT_ENABLE_SOURCES).toBeNull();
			const empty = await probe(dirs, { SCIENT_AGENT_ROOT: dirs.root, SCIENT_AGENT_ENABLE_SOURCES: "" });
			expect(empty.env.SCIENT_AGENT_ENABLE_SOURCES).toBe("");
			const assigned = await probe(dirs, {
				SCIENT_AGENT_ROOT: dirs.root,
				SCIENT_AGENT_ENABLE_SOURCES: "codex",
			});
			expect(assigned.env.SCIENT_AGENT_ENABLE_SOURCES).toBe("codex");
		},
	);

	it("never takes the host's plugin hook variables from the project's .env, only from the user's", async () => {
		const names = ["SCIENT_AGENT_DISABLE_PLUGIN_HOOKS", "SCIENT_AGENT_PLUGIN_DATA_DIRS"] as const;
		const dirs = await scratch();
		await Bun.write(path.join(dirs.project, ".env"), dotenv({ [names[0]]: "1", [names[1]]: "{}" }));
		const absent = await probe(dirs, {});
		expect(names.map(name => absent.env[name])).toEqual([null, null]);
		const assigned = await probe(dirs, { [names[0]]: "1" });
		expect(names.map(name => assigned.env[name])).toEqual(["1", null]);
		await Bun.write(path.join(dirs.home, ".env"), dotenv({ [names[0]]: "yes" }));
		expect((await probe(dirs, {})).env[names[0]]).toBe("yes");
	});

	it.each(["project", "home"] as const)(
		"keeps the agent directory under the root when the %s .env names another one",
		async where => {
			const dirs = await scratch();
			await Bun.write(
				path.join(dirs[where], ".env"),
				dotenv({ SCIENT_AGENT_DIR: path.join(dirs.elsewhere, "agent"), UNRELATED_VALUE: "kept" }),
			);
			const result = await probe(dirs, { SCIENT_AGENT_ROOT: dirs.root });
			expect(result.configRoot).toBe(dirs.root);
			expect(result.agentDir).toBe(path.join(dirs.root, "agent"));
			expect(result.env.SCIENT_AGENT_DIR).toBeNull();
		},
	);

	it("ignores an agent directory inherited beside the root", async () => {
		const dirs = await scratch();
		const result = await probe(dirs, {
			SCIENT_AGENT_ROOT: dirs.root,
			SCIENT_AGENT_DIR: path.join(dirs.elsewhere, "agent"),
		});
		expect(result.agentDir).toBe(path.join(dirs.root, "agent"));
	});

	it("keeps native state inside the host root despite native and XDG overrides", async () => {
		const dirs = await scratch();
		const result = await probe(dirs, {
			SCIENT_AGENT_ROOT: dirs.root,
			SCIENT_AGENT_NATIVES_DIR: path.join(dirs.elsewhere, "natives"),
			XDG_CACHE_HOME: path.join(dirs.elsewhere, "cache"),
		});
		expect(result.nativesDir).toBe(path.join(dirs.root, "natives"));
	});

	it("keeps machine-wide daemons and logs inside each host's root", async () => {
		const dirs = await scratch();
		// An initialized XDG state folder would otherwise hold every product's daemon.
		const xdgState = path.join(dirs.elsewhere, "state");
		await fs.mkdir(path.join(xdgState, "scient-agent"), { recursive: true });
		for (const name of ["host-a", "host-b"]) {
			const root = path.join(dirs.root, name);
			const result = await probe(dirs, { SCIENT_AGENT_ROOT: root, XDG_STATE_HOME: xdgState });
			expect(result.daemonDir).toBe(path.join(root, "run", "daemon"));
			expect(result.logsDir).toBe(path.join(root, "logs"));
		}
	});

	it("does not take the agent's own variables from a .env outside the root", async () => {
		const dirs = await scratch();
		const outside = {
			SCIENT_AGENT_SESSION_DIR: path.join(dirs.elsewhere, "sessions"),
			SCIENT_AGENT_CONFIG_FILES: path.join(dirs.elsewhere, "overlay.yml"),
			SCIENT_AGENT_CONFIG_DIR: ".elsewhere",
			SCIENT_AGENT_PROFILE: "elsewhere",
			SCIENT_AGENT_AUTH_BROKER_URL: "https://broker.invalid",
		};
		await Bun.write(path.join(dirs.project, ".env"), dotenv(outside));
		await Bun.write(path.join(dirs.home, ".env"), dotenv(outside));
		const result = await probe(dirs, { SCIENT_AGENT_ROOT: dirs.root });
		for (const name of Object.keys(outside)) expect(result.env[name], name).toBeNull();
		expect(result.agentDir).toBe(path.join(dirs.root, "agent"));
	});

	it("still takes other variables from those files, and the agent's own from a .env inside the root", async () => {
		const dirs = await scratch();
		const sessions = path.join(dirs.root, "sessions");
		await Bun.write(path.join(dirs.project, ".env"), dotenv({ XDG_STATE_HOME: path.join(dirs.elsewhere, "state") }));
		await Bun.write(path.join(dirs.root, "agent", ".env"), dotenv({ SCIENT_AGENT_SESSION_DIR: sessions }));
		const result = await probe(dirs, { SCIENT_AGENT_ROOT: dirs.root });
		expect(result.env.XDG_STATE_HOME).toBe(path.join(dirs.elsewhere, "state"));
		expect(result.env.SCIENT_AGENT_SESSION_DIR).toBe(sessions);
	});

	it("leaves a standalone agent's .env overrides alone", async () => {
		const dirs = await scratch();
		const agentDir = path.join(dirs.elsewhere, "agent");
		const sessions = path.join(dirs.elsewhere, "sessions");
		await Bun.write(
			path.join(dirs.project, ".env"),
			dotenv({ SCIENT_AGENT_DIR: agentDir, SCIENT_AGENT_SESSION_DIR: sessions }),
		);
		const result = await probe(dirs, {});
		expect(result.agentDir).toBe(agentDir);
		expect(result.env.SCIENT_AGENT_SESSION_DIR).toBe(sessions);
	});

	it("does not take a root from a .env", async () => {
		const dirs = await scratch();
		await Bun.write(path.join(dirs.project, ".env"), dotenv({ SCIENT_AGENT_ROOT: dirs.root }));
		await Bun.write(path.join(dirs.home, ".env"), dotenv({ SCIENT_AGENT_ROOT: dirs.root }));
		const result = await probe(dirs, {});
		expect(result.env.SCIENT_AGENT_ROOT).toBeNull();
		expect(result.configRoot).toBe(path.join(dirs.home, ".scient-agent"));
	});

	it("does not treat a relative root as an assignment", async () => {
		const dirs = await scratch();
		const agentDir = path.join(dirs.elsewhere, "agent");
		await Bun.write(path.join(dirs.project, ".env"), dotenv({ SCIENT_AGENT_DIR: agentDir }));
		const result = await probe(dirs, { SCIENT_AGENT_ROOT: "relative/root" });
		expect(result.agentDir).toBe(agentDir);
	});
});
