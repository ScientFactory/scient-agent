# What Scient changes

Find the contract below, then look up its files and tests in
[divergences.json](../scripts/scient/divergences.json). Check the entry’s status
before replaying a fix. The ledger also records retired and upstreamed work.

## Identity and isolation

- `GEN-IDENTITY` and `GEN-WORDING` generate machine names and reader-facing language.
  Preserve upstream package names, plugin formats (`.omp-plugin`, `OMP_PLUGIN_ROOT`,
  the `omp` manifest key), `omp://`, provider-specific identifiers such as `originator`
  and `User-Agent`, terminal handshakes and Warp’s client name.
- `SA-PRODUCT` exposes the product, version, upstream pin, build ID, RPC versions and
  capabilities in [runtime info](../packages/coding-agent/src/scient/runtime-info.ts).
  Check `scient-agent --runtime-info` before using a host command. Older binaries can
  interpret an unknown command as a prompt.
- `SA-ROOT` separates `.scient-agent` state from OMP. An absolute `SCIENT_AGENT_ROOT`
  set at launch overrides `SCIENT_AGENT_DIR`. Under a host root, external dotenv files
  cannot set `SCIENT_AGENT_*`. No dotenv file can assign the root.
- Native OAuth callbacks still use a per-user lease under `~/.scient-agent/oauth`.
  On macOS and Linux the handler checks for an existing OMP registration. Avoid
  simultaneous sign-ins to the same provider across both products.
- `SA-NATIVE-CACHE` keeps embedded addons distinct across builds sharing an OMP version.
  `SA-NATIVE-EMBED-PATH-TEST` compares canonical paths in the embedding test.
  `SA-WORKER` uses the Scient release to order daemon upgrades. `SA-RPC-SPOOL` uses
  process IDs to reclaim abandoned output folders.
- `SA-SERVICES` disables self-update; the host or installer replaces the executable.
  Startup marketplace refresh and automatic issue reports default to off. Use
  `scient-agent update --plugins` for plugins.

## Sign-in and discovery

- `SA-RPC-START` allows RPC startup without a model. An explicit unresolved model
  still fails. `SA-AUTH` reports shared stores and sign-in status, keeps broker
  credentials under broker control and rechecks sign-ins for missing models.
  `SA-CREDENTIAL-VAULT` scopes each persistent database’s vault key by canonical path.
  Its key derivation text is fixed in Scient’s code, out of the generators’ reach.
- `SA-AUTH-BROKER-UNIX` lets a host supply `SCIENT_AGENT_DEV_CHATGPT_BROKER_URL`
  at launch. The client shares only ChatGPT through this default. Other providers
  stay local. Explicit broker configuration wins. Check `authBrokerTransports` first.
- `SA-DISCOVERY` combines `enabledProviders` with `SCIENT_AGENT_ENABLE_SOURCES`.
  `disabledProviders` wins. Opt into `claude-plugins` or `codex-plugins` explicitly.
  The `claude` alias enables its plugins. The `codex` alias does not.
- `SA-CODEX-PLUGINS` loads supported skills and MCP servers from enabled cached
  plugins. Codex configuration takes precedence over duplicate IDs from the host’s
  `SCIENT_AGENT_CODEX_REMOTE_PLUGINS` list. Scient’s MCP environment and approval
  rules apply. Do not assume Codex’s managed restrictions carry over.
  Use `scient-agent mcp list` and `scient-agent mcp login <name>` for browser sign-in.
- `SA-AGENT-PLUGINS` loads Agent Plugins 1.0.0 and 1.1.0 packages, portable hooks
  included, from every standard package source. Hooks cover the main agent, its
  subagents and side questions (`/btw`, `/omfg`). They judge the text a person or host
  submits, goals, `/tan` work and compaction focus included, before a model holds it, and
  withhold what they refuse from later requests, also what is typed for `cleanse` and
  `commit --context`. The ledger entry lists what they do not
  judge. A denial names the plugin and its reason. A project's plugins may add hooks
  wherever its extension modules load, but do not turn off, hide or replace the user's or
  the host's. Hosts turn hooks off for
  background sessions with `SCIENT_AGENT_DISABLE_PLUGIN_HOOKS=1`, and read the
  supported versions and components from `agentPlugins` in `--runtime-info`.
  `SCIENT_AGENT_PLUGIN_DATA_DIRS` maps package roots to shared data directories and runs
  only the listed packages' hooks; the host delivers their skills and MCP servers itself.
  Scient Desktop uses this map alone. A root also loaded another way loads once.
- `SA-CHATGPT-APPS` lists connected apps with `scient-agent apps --json` and enables
  tools through `SCIENT_AGENT_CHATGPT_APPS`. `SA-DICTATION` uses ChatGPT sign-in for
  `scient-agent dictate <file> --json`, which uploads the recording.

## RPC and tools

Read the [wire definitions](../packages/coding-agent/src/modes/rpc/wire/) before
changing commands or events. Preserve optional fields for older hosts.

- `SA-RPC-END-TURN` lets a top-level RPC session, including a `/tan` fork, end its
  turn while background work runs. Each result starts the next turn, including
  shell jobs with or without a deadline. Subagents still block.
  `SA-RPC-AWAITED-JOBS` lists pending work in `get_state.awaitedJobs`.
- `SA-PLAN-MODE` sends a proposed plan for explicit approval. `SA-ASK-FORM` enables
  structured questions via `set_ask_dialog`. `SA-LIVE-HOST-DELEGATION` routes spoken
  requests to the host via `live_delegation` when `hostDelegation` is enabled.
- `SA-NEXT-MESSAGE` runs `predict_next_message` outside the turn queue.
  `SA-PROMPT-CACHE` reports confirmed cache entries and when warming stops. Over RPC,
  tool and MCP changes reach the next request unless the configuration says otherwise.
  `SA-ANTHROPIC-COMPACTION-FIT` checks transformed input before sending it.
- `SA-FAILURE-KIND` exposes classifier labels in `error.kinds`. `SA-ACCESS-POLICY`
  distinguishes model access refusals from authentication failures. `SA-USAGE-RESET`
  reports provider-stated reset times in epoch milliseconds and omits guesses.
- `SA-CONTEXT` groups MCP tools by service and shortens long skill listings.
  `SA-MCP-APP-ONLY-TOOLS` excludes app-only tools from the model. `SA-SHELL-TRACE`
  leaves shell visualization off by default.

## Native and presentation changes

- `SA-DESKTOP-TABS` lets a user share an installed Chrome profile with Scient
  Desktop through the terminal relay. The extension arbitrates debugger ownership.
  The profile stays private to this feature until the user shares it in extension
  options. This grant covers local relay clients. It does not authenticate a
  particular executable or change standalone Agent access.
  `Scient.profiles` keeps a per-run `id` for options and adds the stable
  `Scient.list` ID as `profileId` only for shared profiles. A shared profile
  with `canCreate: true` supports `Scient.create({profileId, grant, url, active})`
  even if its tab list is empty. The extension opens a blank tab in a normal,
  non-private window, attaches the debugger and starts HTTP(S) navigation
  once the relay reserves the target. The dedicated connection receives
  `{targetId, url, title, userAgent}` and holds the same exclusive loan as
  `Scient.borrow`. Only that creator can close the tab with
  `Scient.release({close: true})` while it still holds the loan. Ordinary
  release, disconnect, user takeover and revocation leave the tab open.

- `SA-MAC-GRANT` picks up newly granted macOS permissions. `SA-AX-QUIET` avoids
  Accessibility calls before trust. `SA-RELAY-BLANK-FRAME` handles a browser relay
  navigation race. `SA-VISION-REQUEST-ORDER` preserves image request order.
- `SA-BRAND` covers the sign-in page, dashboard, Chrome relay and Windows executable.
  The relay uses the Scient symbol for sharing, the toolbar, notifications, the
  working overlay, the side panel and GIF exports. Keep the icon filenames
  stable for extension updates.
  `SA-HOST-PAGES` lets a host open the dashboard itself with `SCIENT_AGENT_HOST_PAGES=1`.
  `SA-EXPORT` embeds the branded viewer in compiled HTML exports.
- For repository policy, native builds and publication see `SA-POLICY`, `SA-SECURITY`,
  `SA-BUILD` and `SA-RELEASE`. Follow [Scient’s maintainer guide](../SCIENT.md).

## Model catalog

- `SA-MODEL-FRESHNESS` exposes `refresh_models {force?: boolean}` (default true).
  Explicit refresh bypasses discovery caches and remints command credentials;
  `force: false` revalidates only stale catalogs using the registry TTL.
  `get_available_models` also returns optional `freshness`, with an ISO
  `lastSuccessAt` or null, `pending`, and a safe aggregate `error` or null.
  The runtime advertises `capabilities.modelDiscoveryRefresh`.
  A models.yml provider's saved list records which key it belongs to, and another key
  never sees it. Signing out keeps it. A key that changes during a refresh repeats the
  refresh for that provider, so no result of the earlier key is published.
  Opening a picker after a key switch refreshes at once. A `!command` key counts as one
  key: a helper's new token and a new account look the same.
  Picker hosts revalidate on open, then use `get_model_picker` for search.
  Several stored keys of one provider count as one set with one list: each session picks its own
  key from the set, so no single key owns the list. Adding or removing a key changes the set.


- `SA-GEMINI-HELIUM` keeps Gemini Helium's lowest thinking level on the Antigravity CLI
  at `low` (instead of Oh My Pi's `minimal`), because agy 1.6.1 refuses `minimal`. Keep
  this override only while Oh My Pi still lists `minimal` for `antigravity-cli` and agy
  still refuses it.

## Left as upstream, on purpose

- Internal package names (`@oh-my-pi/*`) and versions; the native addon is checked against
  the package version. Tuning variables (`PI_*`, `OMP_*`) keep their names.
- Network defaults: the model catalog refreshes from `catalog.stencil.so`, missing syntax
  grammars download from GitHub (`PI_GRAMMARS_URL`), and explicit commands such as
  `clip` (`live.omp.sh`) and `skill` (`skills.omp.sh`) use OMP's services.
- Provider sign-in routes and their request headers.
- The terminal’s π logo, the built-in welcome image and the repository’s root `README.md`.
