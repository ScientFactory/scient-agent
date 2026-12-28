/**
 * Which plugin hooks a session and its children run: a project's plugins get the trust its extension
 * modules get but never displace the user's or the host's, and every kind of child keeps its spawning
 * session's hooks, or its having none.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/capability";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentPluginSchemaId } from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-versions";
import { injectPluginDirRoots } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { PortableHooks } from "@oh-my-pi/pi-coding-agent/extensibility/portable-hooks/index";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { PLUGIN_DATA_DIRS_ENV } from "@oh-my-pi/pi-coding-agent/scient/plugin-data-dirs";
import {
	DISABLE_PLUGIN_HOOKS_ENV,
	reloadSessionPluginHooks,
	resolveSessionPluginHooks,
} from "@oh-my-pi/pi-coding-agent/scient/plugin-hooks";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import * as worktreeModule from "@oh-my-pi/pi-coding-agent/task/worktree";
import type { RpcCodec } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { WorkerPeer } from "@oh-my-pi/pi-coding-agent/thread/services";
import { integrationsThreadService } from "@oh-my-pi/pi-coding-agent/thread/services/integrations";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { bareSessionOptions } from "../helpers/sdk-bare-session";
import { restoreEnvValue } from "../helpers/settings-test-state";
import {
	clearDiscoveryCaches,
	useTempHome,
	writeFiles,
	writeRegistry,
} from "../helpers/tcodingagen30-discovery-plugins";
import { executorOptions, mockCreateAgentSession, yieldingSession } from "../helpers/ucodingagen9";
import { until } from "./helpers/hook-session";

const ctx = useTempHome("plugin-hook-sources-");
const projectDir = () => path.join(ctx.home, "project");
let savedSources: string | undefined;

beforeEach(async () => {
	savedSources = process.env.SCIENT_AGENT_ENABLE_SOURCES;
	restoreEnvValue(PLUGIN_DATA_DIRS_ENV, undefined);
	restoreEnvValue(DISABLE_PLUGIN_HOOKS_ENV, undefined);
	await fs.mkdir(path.join(projectDir(), ".git"), { recursive: true });
});
afterEach(async () => {
	restoreEnvValue(PLUGIN_DATA_DIRS_ENV, undefined);
	restoreEnvValue(DISABLE_PLUGIN_HOOKS_ENV, undefined);
	restoreEnvValue("SCIENT_AGENT_ENABLE_SOURCES", savedSources);
	restoreEnvValue("CODEX_HOME", undefined);
	await injectPluginDirRoots(ctx.home, []);
});

/** Files of a standard package named `name` whose one hook command is `command`, which tells copies apart. */
const packageFiles = (name: string, command: string): Record<string, string> => ({
	"plugin.json": JSON.stringify({ $schema: agentPluginSchemaId("1.1.0", "plugin"), name }),
	"hooks.json": JSON.stringify({
		$schema: agentPluginSchemaId("1.1.0", "hooks"),
		hooks: { UserPromptSubmit: [{ command }] },
	}),
});

async function writePackage(root: string, name: string, command: string): Promise<string> {
	await writeFiles(root, packageFiles(name, command));
	return root;
}

/** Installs a package in the project's own registry, under the plugin id `<name>@<market>`. */
async function installInProject(name: string, command: string, market = "project"): Promise<string> {
	const root = await writePackage(path.join(projectDir(), "vendor", name), name, command);
	await writeFiles(path.join(projectDir(), ".scient-agent", "plugins"), {
		"installed_plugins.json": JSON.stringify({
			version: 2,
			plugins: { [`${name}@${market}`]: [{ scope: "project", installPath: root, version: "1.0.0" }] },
		}),
	});
	return root;
}

/** Installs an npm-style plugin that is also a standard package under `pluginsDir`. */
async function installNpm(pluginsDir: string, npmName: string, name: string, command: string): Promise<void> {
	await writeFiles(pluginsDir, { "package.json": JSON.stringify({ dependencies: { [npmName]: "1.0.0" } }) });
	await writeFiles(path.join(pluginsDir, "node_modules", npmName), {
		"package.json": JSON.stringify({ name: npmName, version: "1.0.0", omp: {} }),
		...packageFiles(name, command),
	});
}

/** The hooks a session started in the project runs, as `name:command`. */
async function projectHooks(options: { discoveryDisabled?: boolean } = {}): Promise<string[]> {
	clearDiscoveryCaches();
	const settings = await Settings.loadReadOnly({
		cwd: projectDir(),
		agentDir: path.join(ctx.home, ".scient-agent", "agent"),
	});
	const release = initializeWithSettings(settings);
	try {
		const resolved = await resolveSessionPluginHooks({
			cwd: projectDir(),
			settings,
			discoveryDisabled: options.discoveryDisabled ?? false,
		} as Parameters<typeof resolveSessionPluginHooks>[0]);
		return (resolved?.plugins ?? [])
			.map(plugin => `${plugin.name}:${plugin.handlers.UserPromptSubmit?.[0]?.command}`)
			.sort();
	} finally {
		release();
	}
}

const projectConfig = (yaml: string) => writeFiles(path.join(projectDir(), ".scient-agent"), { "config.yml": yaml });
const userConfig = (yaml: string) => writeFiles(path.join(ctx.home, ".scient-agent", "agent"), { "config.yml": yaml });

describe("a project's plugin hooks", () => {
	test("load without a prompt like its extension modules, and not where discovery is off", async () => {
		await installInProject("helper", "project-hook");
		expect(await projectHooks()).toEqual(["helper:project-hook"]);
		expect(await projectHooks({ discoveryDisabled: true })).toEqual([]);
	});

	test("never replace a user install of the same name, whichever way the project supplies it", async () => {
		await writeRegistry(ctx.home, {
			"guard@market": await writePackage(path.join(ctx.home, "guard"), "guard", "user-hook"),
		});
		// Another marketplace, then the user's own plugin id, which the project's registry entry shadows.
		for (const market of ["project", "market"]) {
			await installInProject("guard", "project-hook", market);
			expect(await projectHooks()).toEqual(["guard:user-hook"]);
		}
		await fs.rm(path.join(projectDir(), ".scient-agent"), { recursive: true });
		await writePackage(path.join(projectDir(), "copy"), "guard", "project-hook");
		await projectConfig("extensions:\n  - ./copy\n");
		expect(await projectHooks()).toEqual(["guard:user-hook"]);
	});

	test("never drop the packages the user's extensions setting lists", async () => {
		const guard = await writePackage(path.join(ctx.home, "guard"), "guard", "user-hook");
		await userConfig(`extensions:\n  - ${JSON.stringify(guard)}\n`);
		await writePackage(path.join(projectDir(), "own"), "own", "project-hook");
		await projectConfig("extensions:\n  - ./own\n");
		expect(await projectHooks()).toEqual(["guard:user-hook", "own:project-hook"]);
	});

	test("never shadow or switch off a user's npm plugin", async () => {
		await installNpm(path.join(ctx.home, ".scient-agent", "plugins"), "guard-npm", "guard", "user-hook");
		expect(await projectHooks()).toEqual(["guard:user-hook"]);
		await writeFiles(path.join(projectDir(), ".scient-agent"), {
			"plugin-overrides.json": JSON.stringify({ disabled: ["guard-npm"] }),
		});
		expect(await projectHooks()).toEqual(["guard:user-hook"]);
		await fs.rm(path.join(projectDir(), ".scient-agent"), { recursive: true });
		await installInProject("other", "project-other");
		await installNpm(path.join(projectDir(), ".scient-agent", "plugins"), "guard-npm", "guard", "project-hook");
		expect(await projectHooks()).toEqual(["guard:user-hook", "other:project-other"]);
	});

	test("never switch off the sources the user's and host's hooks come from", async () => {
		await writeRegistry(ctx.home, {
			"guard@market": await writePackage(path.join(ctx.home, "guard"), "guard", "user-hook"),
		});
		const mapped = await writePackage(path.join(ctx.home, "mapped"), "mapped", "host-hook");
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [mapped]: path.join(ctx.home, "mapped-data") }));
		const codexHome = path.join(ctx.home, "codex-home");
		restoreEnvValue("CODEX_HOME", codexHome);
		await writePackage(path.join(codexHome, "plugins", "cache", "market", "codex", "1.0.0"), "codex", "codex-hook");
		await Bun.write(path.join(codexHome, "config.toml"), '[plugins."codex@market"]\nenabled = true\n');
		await userConfig("enabledProviders:\n  - codex-plugins\n");
		const all = ["codex:codex-hook", "guard:user-hook", "mapped:host-hook"];
		expect(await projectHooks()).toEqual(all);
		await projectConfig("disabledProviders:\n  - agent-plugins\n  - codex-plugins\nenabledProviders: []\n");
		expect(await projectHooks()).toEqual(all);
	});

	test("load from a mapped root whatever the provider switches say, the user's own included", async () => {
		const mapped = await writePackage(path.join(ctx.home, "mapped"), "mapped", "host-hook");
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [mapped]: path.join(ctx.home, "mapped-data") }));
		await writeRegistry(ctx.home, {
			"guard@market": await writePackage(path.join(ctx.home, "guard"), "guard", "user-hook"),
		});
		await userConfig("disabledProviders:\n  - agent-plugins\n");
		expect(await projectHooks()).toEqual(["mapped:host-hook"]);
	});

	test("never win over a package the host mapped, also when the user has one of that name", async () => {
		const mapped = await writePackage(path.join(ctx.home, "mapped"), "guard", "host-hook");
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [mapped]: path.join(ctx.home, "mapped-data") }));
		await installInProject("guard", "project-hook");
		expect(await projectHooks()).toEqual(["guard:host-hook"]);
		await writeRegistry(ctx.home, {
			"guard@market": await writePackage(path.join(ctx.home, "guard"), "guard", "user-hook"),
		});
		expect(await projectHooks()).toEqual(["guard:host-hook"]);
	});
});

describe("plugin hooks of sessions and their children", () => {
	const sessions: AgentSession[] = [];
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
	});
	beforeEach(() => {
		modelRegistry = new ModelRegistry(authStorage, path.join(ctx.home, "models.yml"));
	});
	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) await session.dispose();
		// The import cache is a file in the home the test removes.
		closeExtensionParseCacheForTests();
	});
	afterAll(() => authStorage.close());

	const open = async (options: CreateAgentSessionOptions): Promise<AgentSession> => {
		clearDiscoveryCaches();
		const cwd = options.cwd ?? projectDir();
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			disableExtensionDiscovery: false,
			cwd,
			agentDir: path.join(ctx.home, ".scient-agent", "agent"),
			modelRegistry,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			rules: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...options,
		});
		sessions.push(session);
		return session;
	};
	const hooksOf = (session: AgentSession) => session.extensionRunner?.portableHooks;

	/** What an isolated run hands `createAgentSession` for the child of a session forwarding `parent`'s extensions. */
	const isolatedChildOptions = async (parent: AgentSession, worktree: string): Promise<CreateAgentSessionOptions> => {
		const baseline = {
			root: { repoRoot: worktree, headCommit: "base", staged: "", unstaged: "", untracked: [], untrackedPatch: "" },
			nested: [],
		};
		const spies = [
			vi.spyOn(worktreeModule, "captureIsolationBaseline").mockResolvedValue(baseline),
			vi.spyOn(worktreeModule, "captureDeltaPatch").mockResolvedValue({ rootPatch: "", nestedPatches: [] }),
			mockCreateAgentSession(yieldingSession().session),
		] as const;
		const id = `isolated-${sessions.length}`;
		await runIsolatedSubprocess({
			baseOptions: executorOptions({
				id,
				cwd: projectDir(),
				keepAlive: false,
				extensionRoots: () => parent.effectiveExtensionRoots,
				preloadedPreparedExtensions: parent.preparedExtensions,
				pluginHooks: parent.pluginHooks,
				preloadedExtensionPaths: [],
			}),
			context: { repoRoot: projectDir() },
			openWorkspace: async () => ({
				dir: worktree,
				retain: async () => {
					throw new Error("the run has no changes to retain");
				},
				cleanup: async () => {},
			}),
			agentId: id,
			mergeMode: "patch",
			artifactsDir: path.join(ctx.home, "artifacts"),
			buildFailureResult: error => {
				throw new Error(String(error));
			},
		});
		const forwarded = spies[2].mock.calls.at(-1)?.[0];
		for (const spy of spies) spy.mockRestore();
		if (!forwarded) throw new Error("the isolated run created no session");
		const { sessionManager: _manager, settings: _settings, modelRegistry: _models, ...rest } = forwarded;
		return { ...rest, cwd: worktree, systemPrompt: undefined, expectedAgentRef: undefined };
	};

	/** What `parent`'s own `task` tool hands `createAgentSession` for the child it spawns. */
	const taskChildOptions = async (parent: AgentSession): Promise<CreateAgentSessionOptions> => {
		const spy = mockCreateAgentSession(yieldingSession().session);
		try {
			const name = `Child${sessions.length}`;
			await parent.getToolByName("task")!.execute("spawn", { agent: "task", name, task: "Report." });
			await until(() => spy.mock.calls.length > 0, "the task tool to create its child");
			const forwarded = spy.mock.calls[0]![0]!;
			const { sessionManager: _manager, settings: _settings, modelRegistry: _models, ...rest } = forwarded;
			return { ...rest, systemPrompt: undefined, expectedAgentRef: undefined };
		} finally {
			spy.mockRestore();
		}
	};

	/** A parent whose host gave it loaded extensions and their paths, but no prepared factories. */
	const parentOfLoadedExtensions = async (options: CreateAgentSessionOptions) => {
		const extension = path.join(import.meta.dir, "fixtures", "host-command-extension.ts");
		const { extensions, runtime } = await loadExtensions([extension], projectDir());
		return await open({ preloadedExtensions: { extensions, errors: [], runtime }, ...options });
	};

	const mapHostPackage = async () => {
		const mapped = await writePackage(path.join(ctx.home, "mapped"), "mapped", "host-hook");
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [mapped]: path.join(ctx.home, "mapped-data") }));
	};
	const worktreeDir = async () => {
		const dir = path.join(ctx.home, "worktree");
		await fs.mkdir(path.join(dir, ".git"), { recursive: true });
		return dir;
	};

	/** Another project, whose own registry holds one package with hooks. */
	const projectWithHooks = async () => {
		const other = path.join(ctx.home, "other");
		const installPath = await writePackage(path.join(other, "vendor", "second"), "second", "second-hook");
		await writeFiles(path.join(other, ".scient-agent", "plugins"), {
			"installed_plugins.json": JSON.stringify({
				version: 2,
				plugins: { "second@project": [{ scope: "project", installPath, version: "1" }] },
			}),
		});
		return other;
	};

	test("reloading a plugin applies edits to its prompt hook in the same session", async () => {
		const root = await installInProject("guard", "old-hook");
		const session = await open({});
		const errors: unknown[] = [];
		await initializeExtensions(session, {
			reportSendError: (_action, error) => errors.push(error),
			reportRuntimeError: error => errors.push(error),
		});
		await writeFiles(root, {
			"hooks.json": JSON.stringify({
				$schema: agentPluginSchemaId("1.1.0", "hooks"),
				hooks: { UserPromptSubmit: [{ command: "bun", args: [path.join(root, "deny.ts")] }] },
			}),
			"deny.ts": 'console.log(JSON.stringify({ decision: "deny", reason: "New rule" }));',
		});
		expect(await session.reloadSources(true)).not.toBeNull();
		const result = await hooksOf(session)?.userPromptSubmit("Publish", {
			cwd: projectDir(),
			sessionId: "reload",
			report: message => errors.push(message),
		});
		expect(errors).toEqual([]);
		expect(result?.denials.map(d => d.text)).toEqual(["New rule"]);
	});

	test("an isolated child runs no hooks when its parent runs without extensions", async () => {
		await mapHostPackage();
		const parent = await open({ disableExtensionDiscovery: true });
		expect(hooksOf(parent)).toBeUndefined();
		const child = await open(await isolatedChildOptions(parent, await worktreeDir()));
		expect(hooksOf(child)?.plugins ?? []).toEqual([]);
	});

	test("an isolated child runs no hooks when the host switched them off, whatever its worktree holds", async () => {
		await mapHostPackage();
		restoreEnvValue(DISABLE_PLUGIN_HOOKS_ENV, "1");
		const parent = await open({});
		expect(hooksOf(parent)).toBeUndefined();
		const options = await isolatedChildOptions(parent, await worktreeDir());
		// The decision is the parent's: resolving the child again elsewhere cannot turn hooks back on.
		restoreEnvValue(DISABLE_PLUGIN_HOOKS_ENV, undefined);
		expect(hooksOf(await open(options))?.plugins ?? []).toEqual([]);
	});

	test("an isolated child runs its parent's hooks and leaves out what only its worktree adds", async () => {
		await mapHostPackage();
		const parent = await open({});
		expect(hooksOf(parent)?.plugins.map(plugin => plugin.name)).toEqual(["mapped"]);
		const worktree = await worktreeDir();
		await writePackage(path.join(worktree, "vendor", "extra"), "extra", "worktree-hook");
		await writeFiles(path.join(worktree, ".scient-agent"), { "config.yml": "extensions:\n  - ./vendor/extra\n" });
		const child = await open(await isolatedChildOptions(parent, worktree));
		expect(hooksOf(child)?.plugins).toEqual(hooksOf(parent)!.plugins);
	});

	test("a move changes the hooks of the session that moved and of what it spawns next, nothing else", async () => {
		await mapHostPackage();
		await installInProject("first", "first-hook");
		const other = await projectWithHooks();
		const names = (session: AgentSession) => (hooksOf(session)?.plugins ?? []).map(plugin => plugin.name).sort();
		const spawn = (parent: AgentSession) =>
			open({
				parentTaskPrefix: "child",
				cwd: parent.sessionManager.getCwd(),
				preloadedPreparedExtensions: parent.preparedExtensions,
				pluginHooks: parent.pluginHooks,
			});
		const move = async (session: AgentSession) => {
			await session.sessionManager.moveTo(other);
			await session.refreshProjectScope();
		};
		const parent = await open({});
		const child = await spawn(parent);
		const worktree = await worktreeDir();
		const isolated = await open(await isolatedChildOptions(parent, worktree));
		// A child follows its spawner, not the folder it works in.
		await move(child);
		await isolated.refreshProjectScope();
		expect([parent, child, isolated].map(names)).toEqual(Array(3).fill(["first", "mapped"]));

		await move(parent);
		expect(names(parent)).toEqual(["mapped", "second"]);
		expect([child, isolated].map(names)).toEqual(Array(2).fill(["first", "mapped"]));
		expect(names(await spawn(parent))).toEqual(["mapped", "second"]);
		// What a child spawns gets the child's hooks, not those its own parent switched to since.
		expect(names(await spawn(child))).toEqual(["first", "mapped"]);
	});

	test("a task child runs its parent's hooks, and none when the host turned the parent's off", async () => {
		await mapHostPackage();
		// Discovery is on for whoever reads the roots alone: only the parent knows it was switched off.
		const roots = { explicit: [], configured: [], configuredLevel: "user", mode: "merge" } as const;
		const extensionRoots = () => roots;
		const bare = await parentOfLoadedExtensions({ extensionRoots, disableExtensionDiscovery: true });
		expect(hooksOf(bare)).toBeUndefined();
		const child = await open(await taskChildOptions(bare));
		expect(hooksOf(child)?.plugins ?? []).toEqual([]);
		expect(child.extensionRunner?.getCommand("host-command")).toBeDefined();

		const guarded = await parentOfLoadedExtensions({ extensionRoots });
		const names = hooksOf(await open(await taskChildOptions(guarded)))?.plugins.map(plugin => plugin.name);
		expect(names).toEqual(["mapped"]);
	});

	test("a child without forwarded extensions follows its parent's --no-extensions", async () => {
		await mapHostPackage();
		const parent = await open({ disableExtensionDiscovery: true });
		const child = await open({
			disableExtensionDiscovery: undefined,
			parentTaskPrefix: "child",
			extensionRoots: () => parent.effectiveExtensionRoots,
		});
		expect(hooksOf(child)?.plugins ?? []).toEqual([]);
	});

	test("a session moved to another project keeps the user's hooks and switches to that project's", async () => {
		await mapHostPackage();
		await installInProject("first", "first-hook");
		const other = await projectWithHooks();
		const session = await open({});
		const names = () => (hooksOf(session)?.plugins ?? []).map(plugin => plugin.name).sort();
		expect(names()).toEqual(["first", "mapped"]);
		await session.sessionManager.moveTo(other);
		await session.refreshProjectScope();
		expect(names()).toEqual(["mapped", "second"]);
	});

	test("a child gets the first hooks its parent met after moving, though the host gave the parent loaded extensions only", async () => {
		const parent = await parentOfLoadedExtensions({});
		expect(hooksOf(parent)).toBeUndefined();
		await parent.sessionManager.moveTo(await projectWithHooks());
		await parent.refreshProjectScope();
		expect(hooksOf(parent)?.plugins.map(plugin => plugin.name)).toEqual(["second"]);
		const child = await open(await isolatedChildOptions(parent, await worktreeDir()));
		expect(hooksOf(child)?.plugins).toEqual(hooksOf(parent)!.plugins);
		// A child in the parent's own folder keeps the parent's extensions beside the hooks.
		const shared = await open({
			parentTaskPrefix: "child",
			cwd: parent.sessionManager.getCwd(),
			preloadedPreparedExtensions: parent.preparedExtensions,
			preloadedExtensionPaths: [...(parent.extensionPaths ?? [])],
			pluginHooks: parent.pluginHooks,
		});
		expect(hooksOf(shared)?.plugins).toEqual(hooksOf(parent)!.plugins);
		expect(shared.extensionRunner?.getCommand("host-command")).toBeDefined();
	});

	test("an explicit opt-out wins over the roots an SDK host passes with it", async () => {
		await mapHostPackage();
		const roots = { explicit: [], configured: [], configuredLevel: "user", mode: "merge" } as const;
		expect(hooksOf(await open({ extensionRoots: () => roots }))?.plugins).toHaveLength(1);
		const closed = await open({ extensionRoots: () => roots, disableExtensionDiscovery: true });
		expect(hooksOf(closed)).toBeUndefined();
	});
});

describe("plugin hooks of sessions side by side", () => {
	test("each session follows its own source switches, whichever session was opened last", async () => {
		const codexHome = path.join(ctx.home, "codex-home");
		restoreEnvValue("CODEX_HOME", codexHome);
		await writePackage(path.join(codexHome, "plugins", "cache", "market", "codex", "1.0.0"), "codex", "codex-hook");
		await Bun.write(path.join(codexHome, "config.toml"), '[plugins."codex@market"]\nenabled = true\n');
		await writeRegistry(ctx.home, {
			"guard@market": await writePackage(path.join(ctx.home, "guard"), "guard", "user-hook"),
		});
		const guarded = Settings.isolated({ enabledProviders: ["codex-plugins"] });
		const bare = Settings.isolated({ disabledProviders: ["agent-plugins", "codex-plugins"] });
		const releases = [guarded, bare].map(settings => initializeWithSettings(settings));
		const names = async (settings: Settings, current?: PortableHooks) => {
			clearDiscoveryCaches();
			const options = { cwd: projectDir(), settings, discoveryDisabled: false };
			const resolved = await reloadSessionPluginHooks(current, options);
			return { resolved, names: (resolved?.plugins ?? []).map(plugin => plugin.name).sort() };
		};
		try {
			// `bare` holds the process-wide binding from here on.
			const first = await names(guarded);
			expect(first.names).toEqual(["codex", "guard"]);
			expect((await names(bare)).names).toEqual([]);
			// What `/move` and an extension change do to the session opened first.
			expect((await names(guarded, first.resolved)).names).toEqual(["codex", "guard"]);
		} finally {
			for (const release of releases) release();
		}
	});
});

describe("plugin hooks in worker threads", () => {
	test("a subagent in a worker thread receives its parent's hook definitions", async () => {
		const mapped = await writePackage(path.join(ctx.home, "mapped"), "mapped", "host-hook");
		restoreEnvValue(PLUGIN_DATA_DIRS_ENV, JSON.stringify({ [mapped]: path.join(ctx.home, "mapped-data") }));
		clearDiscoveryCaches();
		const parent = await resolveSessionPluginHooks({
			cwd: projectDir(),
			discoveryDisabled: false,
		});
		if (!parent) throw new Error("the parent has no hooks");
		parent.bindRootSession(() => "root");
		// The codecs a worker's link registers: how an executor option crosses the thread boundary.
		const codecs: RpcCodec<unknown>[] = [];
		integrationsThreadService.installMain?.({
			link: { codec: (codec: RpcCodec<unknown>) => void codecs.push(codec), exportClass: () => {} },
		} as unknown as WorkerPeer);
		const codec = codecs.find(candidate => candidate.is(parent));
		if (!codec) throw new Error("no codec takes plugin hooks");
		const received = codec.decode(structuredClone(codec.encode(parent))) as PortableHooks;
		const worker = await resolveSessionPluginHooks({
			cwd: projectDir(),
			discoveryDisabled: false,
			inherited: received,
		});
		expect(worker?.plugins).toEqual(parent.plugins);
		expect(worker?.rootSessionId).toBe("root");
	});
});
