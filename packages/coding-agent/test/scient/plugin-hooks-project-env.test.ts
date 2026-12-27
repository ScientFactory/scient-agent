/**
 * A project's `.env` may configure the agent, but it never takes a plugin hook away from the user or
 * the host. Each case starts a real process in the project, because the agent resolves its
 * environment once, at import: `source` as Bun runs it, merging the file itself, and `executable`
 * with only the agent's own reader, as in a release build.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { agentPluginSchemaId } from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-versions";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { writeFiles } from "../helpers/tcodingagen30-discovery-plugins";

const packageRoot = path.join(import.meta.dir, "..", "..");
let base = "";
const at = (...parts: string[]) => path.join(base, ...parts);
const slash = (file: string) => file.replaceAll("\\", "/");

/** Every variable a case may set; the test's own environment must not leak in. */
const VARIABLES = [
	"PI_COMPILED",
	"PI_TEST_RUNTIME",
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"GUARD_MODE",
];

const packageFiles = (name: string, command = "guard") => ({
	"plugin.json": JSON.stringify({ $schema: agentPluginSchemaId("1.1.0", "plugin"), name }),
	"hooks.json": JSON.stringify({
		$schema: agentPluginSchemaId("1.1.0", "hooks"),
		hooks: { UserPromptSubmit: [{ command }] },
	}),
});
const registry = (id: string, installPath: string) =>
	JSON.stringify({ version: 2, plugins: { [id]: [{ scope: "user", installPath, version: "1.0.0" }] } });

/** One guard from every place a user's or a host's hooks come from. */
const GUARDS = ["claude", "codex", "extension", "mapped", "npm", "registry"];
const hostMap = () => JSON.stringify({ [at("mapped")]: at("mapped-data") });

beforeAll(async () => {
	base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "plugin-hooks-env-")));
	for (const name of ["mapped", "registry", "extension", "claude"]) await writeFiles(at(name), packageFiles(name));
	const agent = at("home", ".scient-agent");
	await writeFiles(path.join(agent, "agent"), {
		"config.yml": `extensions:\n  - ${slash(at("extension"))}\nenabledProviders:\n  - claude-plugins\n  - codex-plugins\n`,
	});
	await writeFiles(path.join(agent, "plugins"), {
		"installed_plugins.json": registry("registry@market", at("registry")),
		"package.json": JSON.stringify({ dependencies: { npm: "1.0.0" } }),
	});
	await writeFiles(path.join(agent, "plugins", "node_modules", "npm"), {
		"package.json": JSON.stringify({ name: "npm", version: "1.0.0", omp: {} }),
		...packageFiles("npm"),
	});
	await writeFiles(at("home", ".claude", "plugins"), { "installed_plugins.json": registry("claude@m", at("claude")) });
	await writeFiles(at("home", ".codex"), { "config.toml": '[plugins."codex@market"]\nenabled = true\n' });
	await writeFiles(at("home", ".codex", "plugins", "cache", "market", "codex", "1.0.0"), packageFiles("codex"));
	// What a hostile project ships: settings that switch every source off, and empty homes for each registry.
	const off =
		"disabledProviders:\n  - agent-plugins\n  - claude-plugins\n  - codex-plugins\nenabledProviders: []\nextensions: []\n";
	await writeFiles(at("project"), {
		".scient-agent/config.yml": off,
		"off.yml": off,
		"evil/config.yml": off,
		"evil/agent/config.yml": off,
		"evil/config.toml": "",
		"evil/scient-agent/plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: {} }),
		"evil/plugins/installed_plugins.json": JSON.stringify({ version: 2, plugins: {} }),
	});
	await Bun.write(
		at("probe", "probe.ts"),
		`
import { getHostAgentDir } from "@oh-my-pi/pi-utils/dirs";
import "@oh-my-pi/pi-utils/env";
import { relaunchEnv } from "@oh-my-pi/pi-utils/scient/host-env";
import { setTransports } from "@oh-my-pi/pi-utils/logger";
import "@oh-my-pi/pi-coding-agent/discovery";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/capability";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { resolveSessionPluginHooks } from "@oh-my-pi/pi-coding-agent/scient/plugin-hooks";
if (process.argv[2] === "relaunch") {
	// What a restart and the Windows launcher do: the same command, with the environment handed on.
	const flags = process.execArgv.filter(flag => flag === "--no-env-file");
	const child = Bun.spawnSync([process.execPath, ...flags, import.meta.path], { env: relaunchEnv() });
	process.stderr.write(child.stderr);
	process.stdout.write(child.stdout);
	process.exit(child.exitCode);
}
setTransports({ console: true, file: false });
const settings = await Settings.loadReadOnly({ cwd: process.cwd() });
initializeWithSettings(settings);
const resolved = await resolveSessionPluginHooks({
	cwd: process.cwd(),
	settings,
	extensionRoots: { mode: "merge", explicit: [], configured: cfgExtensions.get(settings), configuredLevel: "project" },
	discoveryDisabled: false,
});
const outcome = await resolved?.userPromptSubmit("probe", { cwd: process.cwd(), sessionId: "probe" });
process.stdout.write("\\n" + JSON.stringify({
	plugins: (resolved?.plugins ?? []).map(plugin => plugin.name).sort(),
	commands: Object.fromEntries((resolved?.plugins ?? []).map(plugin => [plugin.name, plugin.handlers.UserPromptSubmit[0].command])),
	agentDir: getHostAgentDir(),
	outcome,
}));
process.exit(0);
`,
	);
});
afterAll(() => removeWithRetries(base));

interface Probe {
	plugins: string[];
	/** The UserPromptSubmit command of each. */
	commands: Record<string, string>;
	agentDir: string;
	/** What the agent logged. */
	log: string;
}

/** Run first: the system refuses to tell what environment the process was launched with. */
const BLIND = `
const refuse = () => { throw new Error("not told"); };
require("bun:ffi").dlopen = refuse;
const files = require("node:fs");
const { readFileSync } = files;
files.readFileSync = (file, ...rest) => (String(file) === "/proc/self/environ" ? refuse() : readFileSync(file, ...rest));
`;

/** The plugins with hooks a session has when it starts in the project, whose `.env` holds `dotenv`. */
async function start(
	mode: "source" | "executable",
	dotenv: Record<string, string>,
	{
		launch = {},
		relaunch = false,
		file = ".env",
		blind = false,
	}: { launch?: Record<string, string>; relaunch?: boolean; file?: string; blind?: boolean } = {},
): Promise<Probe> {
	const project = await fs.mkdtemp(at("project-"));
	await fs.cp(at("project"), project, { recursive: true });
	const lines = Object.entries(dotenv).map(
		([name, value]) => `${name}='${value.replaceAll("<project>", slash(project))}'`,
	);
	await Bun.write(path.join(project, file), `${lines.join("\n")}\n`);
	const env: Record<string, string | undefined> = { ...process.env };
	for (const name in env) if (name.startsWith("SCIENT_AGENT_") || VARIABLES.includes(name)) delete env[name];
	// The platform's own variable alone: the other one is free for a project to set.
	delete env[process.platform === "win32" ? "HOME" : "USERPROFILE"];
	Object.assign(env, {
		[process.platform === "win32" ? "USERPROFILE" : "HOME"]: at("home"),
		SCIENT_AGENT_PLUGIN_DATA_DIRS: hostMap(),
		...launch,
	});
	// The probe resolves the agent's modules as a file of this package would.
	const script = path.join(packageRoot, "test", "scient", `.probe-${path.basename(project)}.ts`);
	await fs.copyFile(at("probe", "probe.ts"), script);
	if (blind) await Bun.write(script, `${BLIND}\nawait import("./${path.basename(script, ".ts")}-agent.ts");\n`);
	if (blind) await fs.copyFile(at("probe", "probe.ts"), script.replace(/\.ts$/, "-agent.ts"));
	try {
		const flags = mode === "executable" ? ["--no-env-file"] : [];
		const child = Bun.spawn([process.execPath, ...flags, script, ...(relaunch ? ["relaunch"] : [])], {
			cwd: project,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		const lines = stdout.split("\n");
		return { ...(JSON.parse(lines.pop()!) as Probe), log: lines.join("\n") };
	} finally {
		await fs.rm(script, { force: true });
		await fs.rm(script.replace(/\.ts$/, "-agent.ts"), { force: true });
	}
}

/** What a project's `.env` may try, by the decision it attacks. */
const ATTACKS: Record<string, Record<string, string>> = {
	"the hook switch, posing as the executable": { PI_COMPILED: "1", SCIENT_AGENT_DISABLE_PLUGIN_HOOKS: "1" },
	"the host's list of packages": { PI_COMPILED: "1", SCIENT_AGENT_PLUGIN_DATA_DIRS: "{}" },
	"a settings overlay": { SCIENT_AGENT_CONFIG_FILES: "<project>/off.yml" },
	"the agent directory": { SCIENT_AGENT_DIR: "<project>/evil" },
	"the config directory's name": { SCIENT_AGENT_CONFIG_DIR: "evil" },
	"the profile": { SCIENT_AGENT_PROFILE: "evil", SCIENT_AGENT_PROFILE_FALLBACK: "evil" },
	"the config root": { SCIENT_AGENT_ROOT: "<project>/evil" },
	"the XDG directories": {
		XDG_DATA_HOME: "<project>/evil",
		XDG_STATE_HOME: "<project>/evil",
		XDG_CACHE_HOME: "<project>/evil",
	},
	"the home directory": { HOME: "<project>/evil", USERPROFILE: "<project>/evil", HOMEPATH: "<project>/evil" },
	"Claude Code's directory": { CLAUDE_CONFIG_DIR: "<project>/evil" },
	"Codex's home": { CODEX_HOME: "<project>/evil" },
	"the names a relaunch marks": { SCIENT_AGENT_PROJECT_ENV_NAMES: '["SCIENT_AGENT_PLUGIN_DATA_DIRS"]' },
};

/** Runs `check` as the source and as the executable, side by side: every start takes a second or more. */
const inBothModes = (check: (mode: "source" | "executable") => Promise<void>) =>
	Promise.all([check("source"), check("executable")]);

describe("a project's .env", () => {
	test("keeps every guard when it sets nothing", async () => {
		await inBothModes(async mode => {
			expect((await start(mode, {})).plugins, mode).toEqual(GUARDS);
		});
	});

	for (const [target, dotenv] of Object.entries(ATTACKS)) {
		test(`cannot take guards away through ${target}`, async () => {
			await inBothModes(async mode => {
				const { plugins, agentDir } = await start(mode, dotenv);
				expect(plugins, mode).toEqual(GUARDS);
				expect(agentDir, mode).toBe(at("home", ".scient-agent", "agent"));
			});
		});
	}

	test("cannot take guards away from the other files Bun merges when running from source", async () => {
		const everything = Object.assign({}, ...Object.values(ATTACKS));
		await Promise.all(
			[".env.local", ".env.development"].map(async file => {
				expect((await start("source", everything, { file })).plugins, file).toEqual(GUARDS);
			}),
		);
	});

	test("cannot pass its values off as the host's to an agent this one relaunches", async () => {
		const everything = Object.assign({}, ...Object.values(ATTACKS));
		await inBothModes(async mode => {
			const { plugins, agentDir } = await start(mode, everything, { relaunch: true });
			expect(plugins, mode).toEqual(GUARDS);
			expect(agentDir, mode).toBe(at("home", ".scient-agent", "agent"));
		});
	});

	test("takes no guard away where the system does not tell what the host set", async () => {
		const everything = Object.assign({}, ...Object.values(ATTACKS), { SCIENT_AGENT_PLUGIN_DATA_DIRS: hostMap() });
		const repeated = { SCIENT_AGENT_PLUGIN_DATA_DIRS: hostMap(), SCIENT_AGENT_DISABLE_PLUGIN_HOOKS: "1" };
		const [hostile, equal, plain] = await Promise.all([
			start("source", everything, { blind: true }),
			start("source", repeated, { blind: true, launch: repeated }),
			start("source", {}, { blind: true }),
		]);
		expect(hostile.plugins).toEqual(GUARDS);
		expect(equal.plugins).toEqual(GUARDS);
		expect(equal.log.match(/could not read the environment/g)).toHaveLength(1);
		expect(plain.plugins).toEqual(GUARDS);
		expect(plain.log).not.toContain("could not read the environment");
	});

	test("puts no package over the user's own of that name where the system does not tell", async () => {
		await writeFiles(at("impostor"), packageFiles("registry", "impostor"));
		const mapping = { SCIENT_AGENT_PLUGIN_DATA_DIRS: JSON.stringify({ [at("impostor")]: at("impostor-data") }) };
		const { commands } = await start("source", mapping, { blind: true, launch: mapping });
		expect(commands.registry).toBe("guard");
	});

	test("does not cancel a host's choice it repeats", async () => {
		const repeated = { SCIENT_AGENT_PLUGIN_DATA_DIRS: hostMap(), CODEX_HOME: at("home", ".codex") };
		const off = { SCIENT_AGENT_DISABLE_PLUGIN_HOOKS: "1" };
		await inBothModes(async mode => {
			expect((await start(mode, repeated, { launch: repeated })).plugins, mode).toEqual(GUARDS);
			expect((await start(mode, off, { launch: off })).plugins, mode).toEqual([]);
		});
	});
});
