/**
 * Test preload: a test run never inherits the agent root a host assigned.
 *
 * Scient Desktop launches the agent with these variables pointing at a person's
 * live instance, and the agent's shell children keep them, so `scient-agent`
 * commands run there still configure that person's agent. A test run from the
 * same shell would otherwise resolve, and write into, the live root (a host root
 * outranks the `SCIENT_AGENT_DIR` that tests set). Without them a test keeps to
 * the temporary or standalone state it sets up.
 *
 * Bun reads `bunfig.toml` from the working directory only, so the root and every
 * package whose tests resolve agent state name this file. Under Bun, a child
 * started with `Bun.spawn` and no `env` still receives the environment the test
 * process started with; children given `process.env`, and every in-process read,
 * see it cleared.
 */
const HOST_ASSIGNED = [
	"SCIENT_AGENT_ROOT",
	"SCIENT_AGENT_CONFIG_FILES",
	"SCIENT_AGENT_ENABLE_SOURCES",
	"SCIENT_AGENT_HOST_PAGES",
	"SCIENT_AGENT_CHATGPT_APPS",
	"SCIENT_AGENT_DEV_CHATGPT_BROKER_URL",
	"SCIENT_AGENT_CONNECTOR_LOAD_MODE",
];

for (const name of HOST_ASSIGNED) delete process.env[name];
