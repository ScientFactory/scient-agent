# Scient Agent: maintainer guide

Scient Agent is the native research agent of [Scient](https://github.com/ScientFactory/scient-desktop). It is built from [Oh My Pi](https://github.com/can1357/oh-my-pi) (OMP): it inherits OMP's agent runtime whole and changes what makes it a separate product. A machine can run Scient Agent and a stock `omp` side by side without either reading, changing, or updating the other.

`scient.json` records the product version and the exact upstream release this tree derives from. A release run writes the version it releases into its own checkout and never commits it, so on `main` the version is only what a build outside a release reports.

## What Scient changes

Everything else is upstream's code and behavior.

| Area | Change |
|---|---|
| Name | The executable is `scient-agent`, and shell profile aliases run it. `--version` prints `scient-agent/<version>`; `--runtime-info` prints a JSON description (product, version, upstream release and commit, RPC versions, build id) for hosts. Process titles, log files and Windows named pipes carry the name. |
| Wording | The agent calls itself Scient Agent, and its command `scient-agent`, wherever a person or a model reads its words: messages, help, sign-in instructions, prompts, the built-in documentation, window and notification titles. The prompts also address researchers: the model's role is a research and coding assistant, and each personality matches its explanations to the reader's expertise instead of assuming a technical reader. `scripts/scient/rename-wording.ts` generates this. |
| State | The config root is `~/.scient-agent` (project folder `.scient-agent/`), or the absolute directory a host sets in `SCIENT_AGENT_ROOT`. User config lookups, the native addon cache, browser storage state and crash logs follow it. A host's root is authoritative: `SCIENT_AGENT_DIR` is ignored under it, and a `.env` in the project or the home directory cannot set any `SCIENT_AGENT_*` variable (a `.env` inside the root can). The root is taken only from the launch environment, never from a `.env`. Standalone use keeps upstream's `.env` overrides. |
| Variables | The variables that choose where state lives have `SCIENT_AGENT_*` names: `CONFIG_DIR`, `CONFIG_FILES`, `DIR`, `PROFILE`, `SESSION_DIR`, `WORKTREE_DIR`, `AUTH_BROKER_*`, `NATIVES_DIR`, the cache database overrides, the directory, TCP address and re-exec hand-over of Oh My Pi's per-user daemon, and the configuration the agent hands its own workers. OMP's names for them are ignored. Tuning variables (`PI_*`) are unchanged. |
| Dev ChatGPT sign-in | `auth-broker serve --bind unix:/absolute/path` serves a broker root over a private socket beside its `auth-broker.token`. The host can set `SCIENT_AGENT_DEV_CHATGPT_BROKER_URL` at launch; this is an optional default behind explicit broker config, ignored from dotenv files. The agent takes only ChatGPT from that default, and other providers stay local. `--runtime-info` lists the transports the build supports. Existing HTTP brokers are unchanged. |
| Discovery | A host can add foreign user-level sources with `SCIENT_AGENT_ENABLE_SOURCES` (provider ids separated by commas or whitespace). These are unioned with `enabledProviders` for discovery without changing or persisting that setting; `disabledProviders` still wins. The same aliases apply, including `claude` enabling `claude-plugins`. Under a host root, project and home `.env` files cannot add sources. `--runtime-info` lists the plugin sources a host may add (`enableSources`). |
| Codex plugins | The opt-in source `codex-plugins` loads the skills and MCP servers of the Codex plugins a person installed and enabled (`[plugins."<name>@<marketplace>"]` in `$CODEX_HOME/config.toml`, default `~/.codex`, or `[plugins._default]`), from the version Codex runs in its plugin cache, under Codex's own rules: its manifest precedence (a root Agent Plugins `plugin.json`, then `.codex-plugin`, `.claude-plugin`, `.cursor-plugin`), its field types and `./` paths (falling back to `skills/` and `.mcp.json` as Codex does), its skill scan, skill names and the user's `[[skills.config]]` rules, one transport per server with only that transport's fields, package files, skills and launch paths inside the package, a stdio server inheriting only the variables Codex passes (`HOME`, `PATH` and the like, plus its `env_vars`), plugin values taken literally, and each tool call held to the server's `tool_timeout_sec`, or Codex's five-minute default, on a clock that never runs backwards, whatever the call asks to wait and across a sign-in refresh, a reconnect and a replay of the same call (a server with `tool_timeout_sec = 0`, whose every call Codex times out, is skipped). Servers are named `<plugin>@<marketplace>:<server>`; `/mcp enable` and `/mcp disable` toggle them through `disabledServers`. Each imported HTTP server signs in under its own credential (`mcp_oauth:server:…`), which only a definition the `codex-plugins` source supplies can claim and which never stands in for another server's at the same URL: re-signing in keeps its values literal and asks for its configured scopes and `oauth_resource`, reconnecting keeps that sign-in, a sign-in made for another confidential client ID than the plugin now configures (compared exactly) is not used, the sign-in keeps no client secret, so refreshing and re-signing in send only the secret the plugin configures now, a sign-in challenge from the live server is answered for that server and never for a same-named config-file entry, and `/mcp unauth` removes only it. Its OAuth settings are read as Codex reads them (camelCase aliases giving way to snake_case keys); settings Codex refuses (a client secret without a client ID, or either of them blank; `authorization_server_issuer` or `token_endpoint_auth_method` without `ema_auth`) or a client ID or secret with surrounding whitespace skip the server. A server that names its own token (`bearer_token_env_var`) keeps that token and is never signed in with OAuth, and is skipped when the token's variable is unset, as in Codex. `CODEX_HOME`, header credentials and servers' variables come from the environment Scient Agent was launched with, never a `.env` file; a run that cannot tell that environment apart (from source without `--no-env-file` outside Linux, or with an explicit `--env-file`) loads nothing. A server whose tools Codex narrows (`enabled_tools`, or a non-empty `disabled_tools`), hides (`omit_tools_from`), caps (`output_token_limit`) or always asks about (`prompt` or `writes` approval; `auto` follows the session's approval policy, as Scient Agent's approval mode does) is skipped with a warning, because Scient Agent cannot enforce either; so is a server Codex turns off (`enabled = false`, `ema_auth`), one the user's own `[mcp_servers]` replaces, one two plugins declare under the same name, and one with malformed or unsupported fields, while its siblings load. Nothing loads while an organization policy manages Codex, or may and cannot be checked, while `[features] plugins` is off, or when Codex cannot read its `[plugins]` settings. Plugins and servers that run only inside OpenAI's apps (browser, Chrome, computer use, the Codex app's tools, the Computer Use client launcher, Codex's ChatGPT session) are left out, and so are app references, which the ChatGPT apps cover. `codex` does not enable it. |
| MCP sign-in | `scient-agent mcp list` prints each MCP server a conversation loads with its status (connected with its tool count, needs sign-in, failed) and whether a browser sign-in serves it; `scient-agent mcp login <name>` runs that sign-in and prints the page to open, for a host's own Sign in button (`--runtime-info` lists `mcp` in `hostCommands`). A conversation in RPC mode picks up a sign-in made elsewhere at its next prompt. An authorization server that registers only the apps it approved (Figma) refuses Scient Agent until it approves it. |
| Native addon cache | The native cache stays inside a host-assigned root. A compiled binary with a matching manifest loads only its own embedded addon. Each use refreshes a writable addon folder. A valid preinstalled addon can load from a read-only cache. Builds that share an Oh My Pi version keep each other's folders until they have been unused for a week. |
| Symbol | The sign-in page every browser sign-in ends on and the `stats` dashboard show Scient Agent's symbol (`packages/utils/src/scient/scient-agent-symbol.svg.txt`, the file Scient Desktop shows for the agent; copy it over when the symbol changes) in Scient's colors. |
| Shared workers | The tiny model worker, the embedding server and word prediction run in Oh My Pi's per-user daemon. The daemon's build carries Scient Agent's release, not the upstream package version, so a new Scient Agent release has an older release's daemon re-exec into it, which replaces its workers. |
| Daemon leases | Oh My Pi 19.2.1 releases daemon leases acquired after the client disconnects. Scient keeps the separate reconnect regression test synchronized with the lease teardown. |
| Language server reservations | Oh My Pi 19.2.1 releases an LSP instance reserved while a client disconnects, so the next client can acquire it. |
| Updates | `scient-agent update` only updates plugins. The startup update check and the startup marketplace refresh are off, and Oh My Pi's background auto-update is never offered or started. A host or installer replaces the executable. |
| Reporting | Automatic tool-issue reports to OMP's service are off by default. |
| Shell traces | The bash tool records no execution trace unless the user turns `display.shellVisualization` on. Scient Agent's host draws no shell visualization, and every live frame of a running command would carry the whole trace, up to megabytes. |
| Browser relay | Since 19.1 the relay extension reaches its product through a Chrome native-messaging host, named `com.scientfactory.agent.browser` (OMP's is `sh.omp.browser`), which listens on a port the system assigns; each product registers and runs its own, and Chrome shows the extension as Scient Agent. |
| Relay extension connection | Oh My Pi 19.1.1 keeps one native port for the browser's discovery relay and sends the tab list only while the link that requested it is current. This replaces Scient's fix for a late tab list that could leave a newly opened tab attached to a debugger with no owner. |
| Browser action deadline | Oh My Pi 19.2.1 now applies one deadline to retries and native Tern wire requests, rejects late replies, and preserves the last actionability failure. |
| Next message | `predict_next_message` gives an RPC host the prediction of the user's next message that OMP's terminal composer shows after a turn: OMP's prompt and parsing, on the session's model and context, without changing its history. It runs outside the command queue; a newer request replaces one in flight, and a turn or compaction that starts cancels it. |
| Usage-limit reset | A `prompt_result` for a turn stopped by a usage limit carries `error.resetAt`, the time the provider said the limit resets (epoch ms): from its retry hint, the account's usage report, or an earlier stated block, whichever is latest. A time the error states is read from "resets at" as well as Oh My Pi's "reset at", by the agent's own retry too. It is left out when the provider gave no time; the 30-minute guess for a hintless error is never reported. A host can resume the turn at that time. A usage-limited turn whose failure came without an HTTP status reports `error.httpStatus` 429, so a host that shows a usage-limit state for a 429 shows it; a status the provider sent is kept. |
| Prompt cache | An assistant reply's `message_end` carries `promptCache` (`tier`, `touchedAt`, `ttlMs`): the prompt-cache entry its response confirmed, while the next request would still read it. It is left out for a cache that never expires and for an entry the agent only inferred. A host can compact an idle conversation just before a one-hour entry expires, so the summary reads a warm cache. Each time warming stops, whatever stopped it, a `cache_warming_stopped` frame names the reason, stamps `stoppedAt` (epoch ms at the agent, independent of delivery time), and carries the same entry as warming left it, with `touchedAt` the last refresh that hit; it is left out on the same terms, including after the conversation changed. A host compacts an idle conversation on a five-minute cache at that frame, while nothing keeps the cache warm any longer. The agent's own idle compaction stays a terminal feature and never runs over RPC. |
| Plan mode | Oh My Pi plans only in its terminal and for ACP clients. Over RPC, the `plan` command (`enter`, `exit`, `get`) turns plan mode on: the agent reads and drafts a plan file but changes nothing else. When it proposes the plan, a `plan_proposed` frame carries the plan, and a select request asks the host to approve it while the run waits. Only an explicit approval leaves plan mode, and the same run then carries out the plan. Refine asks the host what to change, and that answer, like any typed answer, reaches the model as feedback; planning goes on. An answer that comes after plan mode ended never approves, and a new, switched or forked conversation starts outside plan mode. Each time plan mode turns on or off, a `plan_updated` frame tells the host. Planning is refused while a goal is set. |
| Failure kinds | A `prompt_result` for a failed turn carries `error.kinds`, the error classifier's labels for that failure (`auth-failed`, `context-overflow`, `transient`, `usage-limit`, ...), so a host can report why turns fail. A request that never reached the provider (no address, a refused connection, no network, a certificate that did not verify) also carries `network`, which the classifier's flags do not tell apart from a provider's outage. It is left out when the classifier recognized no kind; the labels carry no provider text. |
| Access policy | A provider that serves a model only to the apps it lists (OpenRouter: "… is only available on agentic harnesses") refuses other clients with a 403. Oh My Pi reads a bare 403 as a failed sign-in, so the person was sent to fix a key that works. The refusal is an account policy: the agent tries the model's fallback chain, and the turn's `error.kinds` carries `account-policy`. |
| Google tool enums | Cloud Code Assist takes a Claude model's tool schemas in its legacy `parameters` field, whose enums must be strings: one numeric enum (`[-1, 1]`) in any tool made Google refuse every request of the session with a 400. As on the Gemini path, an enum with a value that is not a string is left out and the field keeps its type. |
| macOS Accessibility prompt | The agent sends no Accessibility message while macOS doesn't trust it, so a computer call that refuses for lack of a permission never makes macOS ask. Only the host asks for permissions. |
| Live voice delegation | `live_connect` with `hostDelegation` sends each request the voice model delegates to the host as a `live_delegation` frame instead of starting a turn, so a host that owns its turns (Scient Desktop) sends it as the user's message. The live session still reads that turn's answer. A host that runs the turn elsewhere, such as in the conversation's own agent while the call runs in a separate one, reports its progress and answer with `live_report`. Without the flag nothing changes. |
| Dictation | `scient-agent dictate <file>` transcribes a recording with ChatGPT's dictation service, the one the ChatGPT and Codex apps use, through the stored ChatGPT sign-in. With `--json` it prints `{ "text" }`, or `{ "error": { "kind", "message" } }` and exits 1, so a host (Scient Desktop's microphone) can show its own message. ChatGPT keeps the uploaded recording as a file for 30 days, as it does for its own apps' dictation. |
| ChatGPT apps | `scient-agent apps [--json]` lists the apps the person connected in ChatGPT (Gmail, Google Drive and the others), through the stored ChatGPT sign-in and the apps server the Codex apps use. A host that sets `SCIENT_AGENT_CHATGPT_APPS` (`all`, app ids, `-<id>` to leave one out) gets those apps' tools in its sessions, named `<app>__<tool>` and loaded on demand. If an existing extension uses the same name, it keeps it and the ChatGPT tool uses a `chatgpt__` fallback name. ChatGPT's own built-in features on that server are left out. |
| Tool context | The command catalog lists each service described by `mcpServerDescription` once. A row lists its mounted command names when they fit (4,000 UTF-8 bytes per service, 8,000 overall), otherwise it shows the count. Read `help://services/<key>` for tool summaries and exact command names. Run `<command> --help` in bash for usage. Tools with explicit inline help and services without a description keep ordinary command discovery. Sessions without `read` use per-command discovery. The computer manual loads at `help://eval/computer` or inline without `read`. Its policy stays in the system prompt. |
| HTML exports | Oh My Pi's binaries load the export viewer from its CDN. Scient's viewer differs by its wording, so a compiled Scient Agent carries its viewer inside the exported page. The page still loads two pinned libraries from `stencil.so`. |
| Stats dashboard | The dashboard's tab icon is Scient Agent's symbol. With `SCIENT_AGENT_HOST_PAGES=1` the agent reports the dashboard's address and opens no system browser, so a host can show it. |
| RPC output spool | While a host is not reading, the agent spools the frames it cannot deliver to temporary files, which Oh My Pi caps at 128 MiB undelivered. Their folder is named `scient-agent-rpc-output-<pid>-…`, and an agent removes the folders of agents that were killed when it starts; other products' folders stay. |
| Sign-ins | Over RPC the agent starts without a model (a host signs in and picks one afterwards; a model named with `--model` that cannot be resolved still ends the run). `get_login_providers` includes optional `emails` containing active stored OAuth identities, without tokens or keys; absent provider metadata stays absent. It also reports each entry's `kind` (`account` or `key`) whether a sign-in is `stored`, and the `store` it is kept under: two entries with one `store` are two ways to sign in to one account and share status and sign-out. `logout` without `credentialId` removes an entry's stored sign-ins and fails when the store still holds them afterwards; with an integer `credentialId`, it retains upstream's per-account removal and reports remaining authentication. When the active credential store is an auth broker's snapshot (`credentials.heldByBroker`), the broker owns the sign-ins: they are listed as not stored and `logout` is refused. `set_model` re-reads the sign-in store before it reports a model as missing, so a session that was already running finds a sign-in completed in another process. It revalidates the active local or broker-backed store and runs the sign-in hooks again (`ModelRegistry.reapplySignInProjections`), and rediscovers that provider's models only when the session holds no discovered catalog for it. No static reload runs, so nothing that was usable is lost. A model that only a second account of an already discovered provider has is still reported missing until the session restarts. |
| Questions | RPC hosts receive the `ask` tool's whole HTML form by default and answer with the form values by control name. A host that enables `set_ask_dialog`, such as Scient Desktop, receives all fields on one ask card. Choices show the options and the agent's recommendation, text fields accept free text, and the question text includes findings, lists, tables, code and picture descriptions. A field that fails validation returns on the card with the reason. |

Left as upstream, on purpose:

- Internal package names (`@oh-my-pi/*`) and package versions. The native addon is stamped with and checked against the package version.
- The `omp://` internal URL scheme, the `.omp-plugin` marketplace format, the `${OMP_PLUGIN_ROOT}` substitution and the `omp` key in a plugin's `package.json`: these are formats plugins are written against.
- Which configuration is discovered, apart from the host's additive opt-in above. Claude and Codex installed plugins remain opt-in through `enabledProviders` or `SCIENT_AGENT_ENABLE_SOURCES`. Oh My Pi 19.4.0 migrates other legacy foreign home-directory configuration and still reads supported project-local sources. Scient Agent does not read `.omp` for normal discovery.
- Model discovery. On startup the agent refreshes the model catalog from `catalog.stencil.so` (cached, conditional, falls back to the bundled list) and asks several model providers for their public model lists.
- Syntax grammars the executable does not bundle are downloaded on first use from the `stencil-hq/wasm-grammars` releases on GitHub (`PI_GRAMMARS_URL`). Each is checked against a pinned SHA-256 and kept in the natives folder.
- `share`, `collab`, `stream` and the skill registry still default to OMP's services. They run only on an explicit command.
- Provider sign-in routes and their request headers.
- Native sign-in helper state stays under `~/.scient-agent/oauth` even when a host assigns a root. A URL-scheme handler is registered once per user, and that folder holds the lease that keeps two agent processes from registering it at once. OMP uses the same URL schemes with its own lease, so on macOS and Linux Scient Agent refuses to start a sign-in while an OMP sign-in helper holds the scheme, and checks again just before it registers its own. The two products cannot fully exclude each other: a stock `omp` does not know Scient Agent's helper, so starting the same vendor's sign-in in both at once can make one of the two attempts fail. Windows has no such check yet.
- What the agent calls itself to another program or service: the `originator` and the `User-Agent` that some provider requests carry, the terminal handshake, Warp's agent name. These are part of how a service recognizes the client.
- The line a background process of the agent prints when it is ready (`omp lsp mux listening on ...`). The pattern that waits for it is saved with the process's record, so a later build must print what an earlier build waits for.
- The message that says Oh My Pi holds a sign-in link: it is about the other product.
- Benchmark tooling (`packages/metaharness`, `packages/typescript-edit-benchmark`) and the sentence about RoboOMP, upstream's issue bot: there `omp` is the agent they run.
- The terminal interface's π logo and icon: the symbol has no terminal drawing yet. Scient drives the agent over RPC, where neither shows.
- The built-in welcome image, changelogs and READMEs, and the names of tuning variables (`PI_*`, `OMP_*`) where the documentation mentions them.

## Keeping Scient's changes apart

Scient Agent follows every Oh My Pi release. Each alignment replays Scient's changes onto the new release, and its cost is set by how much of Scient sits inside Oh My Pi's files: a line Scient edited conflicts whenever upstream edits it or the line beside it, and a file Scient owns never does. Keeping Scient apart is therefore the first rule of every change in this repository, before convenience and before a smaller diff today. It also keeps the code readable: Scient's behavior is found in Scient's files, and Oh My Pi's code reads as upstream wrote it.

Every difference from Oh My Pi takes the first of these forms that works:

1. **No change.** Use what Oh My Pi already offers: a setting, an environment variable, a flag, an extension or a plugin. A fix that Oh My Pi itself needs is proposed upstream; until it lands it is a hook like any other, and its ledger entry says so.
2. **Generated.** A mechanical change is a rule in a generator, never a hand edit. The names a program or the system reads (state folders, variables, pipes, the executable, log, helper and service names, ports) are `rename-identity.ts`'s; the words a person or a model reads are `rename-wording.ts`'s. A rule names exactly what it rewrites, and a rule whose text upstream moved stops the generator with the file and the text. An alignment regenerates both instead of resolving their conflicts, and the tests that expect a name change with the code that has it.
3. **Scient's own files.** Logic, types, constants, messages and tests live in files Scient adds, under a `scient/` folder: `scripts/scient/`, `packages/<package>/src/scient/`, `packages/<package>/test/scient/`, `packages/natives/native/scient/`. The path alone shows that a file is Scient's, and the generators never rewrite one. The few owned files elsewhere are listed in the ledger: `SCIENT.md`, `scient.json`, `.github/README.md` (which GitHub shows in place of Oh My Pi's README), `.github/workflows/scient.yml` and the packages' `bunfig.toml` test preloads.
4. **A marked hook.** What has to happen inside an Oh My Pi file is a hook into Scient's code:
   - **Small.** An import, a call, a guard or a changed value. Anything with logic of its own is a function in Scient's files that the hook calls.
   - **Added rather than edited.** Add lines beside Oh My Pi's instead of changing them: a separate `import` statement rather than a name in upstream's list, a guard before a statement rather than a rewritten condition, a wrapper around upstream's expression (`workerTag(upstreamTag)`) rather than a new one.
   - **One owner per file** where it can be, so a conflict names one contract.
   - **Around Oh My Pi's code, not into it.** Never reformat, rename, reorder or re-comment upstream lines around a hook.
   - **Oh My Pi's tests stay as written.** Scient's tests go in Scient's test files, and a generator renames what an upstream test expects together with the code. Only a test of behavior a contract changes on purpose changes by hand, in a marked block of that contract, so it asserts what Scient Agent does.
   - **Marked**, in the file's own comment syntax:

   ```ts
   // scient(SA-AUTH): begin - A sign-in completed in another process reaches a running session.
   ...the changed lines...
   // scient(SA-AUTH): end
   ```

   `#` replaces `//` in Python, YAML, TOML, shell and Bazel files, `<!-- ... -->` in Markdown, HTML, SVG and XML, and `{/* ... */}` inside JSX. A marker is a comment of its own, never a line inside a string, a template, a block comment, a code block, an HTML attribute or raw text such as `<textarea>` or `<title>`; a change inside such text is wrapped from outside it, or made by a generator. The checker reads JavaScript and TypeScript with their parser, Markdown by rendering it and reading the HTML with an HTML tokenizer, and Rust with a lexer to hold this, and reports a file they cannot read unambiguously; in other languages review does. A removal leaves a block where the lines were; where blocks sit side by side, review decides which of them explains it. The checker cannot tell a hook retired right beside a generated line from a deletion: retire such a hook at the next alignment by leaving its contract out of the replay. Blank lines a change adds go inside its block, or the block ends directly before the next line of Oh My Pi's code.

`scripts/scient/divergences.json` is the ledger: one entry per contract (`SA-AUTH`, `SA-ROOT`, ...), naming what stays true, the files Scient owns, the Oh My Pi files that carry its markers, and any Oh My Pi file it deletes, changes by JSON pointer (JSON holds no comments), or changes without markers because a marker would change what the file does. An entry that upstream absorbed or Scient dropped stays as `upstreamed` or `retired`, with its disposition.

`scripts/scient/divergence-check.ts` enforces this in CI. On an ordinary pull request it checks every commit after the accepted alignment: a hand-written change to an Oh My Pi file must sit in a block whose entry lists that file, and every file Scient adds must have an owner. On an alignment pull request it checks every commit of the new replay, regenerates each generated commit from its parent to prove it is exactly the generator's output, and requires the pull request's tree to equal the replay's. It shows provenance and coverage, not that a change is minimal or correct: review holds a change to the rules above.

It also measures. Every run reports Scient's footprint in Oh My Pi's code, the marker blocks, the lines inside them and the files they are in, and `--footprint` breaks it down by contract. Each alignment receipt records the footprint, and a pull request that grows it says why.

Generated RPC clients (`rpc-wire.schema.json`, `rpc-wire.generated.ts` and the Python, Rust and Go clients) change only in a `Scient-Generator: rpc` commit, including a rename or removal, and the checker regenerates them whenever their sources change. Dependencies are installed without lifecycle scripts before a generator runs, and the generators run the oxfmt that `fmt:tools` names directly rather than through `bun run`, so no package script can shape a generated commit. What a hand-written commit adds and what it removes are each accounted for. Code returned to Oh My Pi's needs no marker and a JSON value returned to Oh My Pi's needs no registration, so restoring upstream code is never flagged. Retiring a block or a registration means restoring what it covered, or covering it another way. That holds even for a commit that changes only the ledger.

An alignment is accepted with an annotated tag `omp-sync/v<version>` on its replay whose message ends with `Scient-Checkpoint: <commit>`: the commit on `main` the alignment merged as, whose tree equals the replay's. Ordinary pull requests are checked from that commit. An alignment pull request's replay is the branch `replay/omp-v<version>` on `origin`; CI checks it while no tag exists for the new version.

The 18.8.4 alignment predates markers; its in-place changes were accepted with it. From the 18.10.4 alignment on, every hand-written change is marked or registered.

## Branches, releases and upstream updates

- `main` holds Scient Agent. Changes reach it through pull requests that keep their commits (rebase merge; history stays linear). A release is a published GitHub release of the version its run was given, tagged `v<version>` on the `main` commit it was built from: `v0.1.0`, `v0.1.1`, ... A version is used up only when its release is published, so published versions follow each other with no gaps (see Release).
- `main`'s branch protection requires the `CI passed` check (the `passed` job of `.github/workflows/scient.yml`, which fails unless every validation job passed; the release job is not one) on a branch that is up to date with `main`, for administrators too. A job added to the workflow goes into that job's `needs`; no setting changes. A flaky failure is rerun, never merged over.
- Dependabot (`.github/dependabot.yml`) updates only the actions in Scient's workflow, weekly, in one pull request. Automatic security updates are off: their alerts stay on, and a fix to one of Oh My Pi's dependencies comes with an alignment or, if it cannot wait, as a reviewed change a ledger entry covers. Oh My Pi's dependencies change only through an alignment: a bump in `bun.lock`, `Cargo.lock` or a package manifest would be a hand-written change to Oh My Pi's files.
- Scient's commits come in three kinds: the scripts under `scripts/scient/`, generated commits (the output of one generator and nothing else, subject ending in `(generated)`, trailer `Scient-Generator: identity`, `wording` or `rpc`), and hand-written changes (trailer `Scient-Divergence: <ids>` in a replay). A pull request that changes what a script produces carries the output as its own generated commit.
- `upstream` is a fetch-only remote for Oh My Pi. `scient/18.4.8` is the branch the work started on, kept as it was.

Taking a newer Oh My Pi release is one source-alignment pull request, plus a Desktop compatibility change only if the host contract needs one. Replay Scient's changes onto the exact upstream release, regenerate generated changes, and import the resulting tree into a branch based on Scient `main`. Never rewrite `main`, published release tags or accepted alignment checkpoints. The agent loop, tools, Skills, MCP, interpreters and delegation remain inherited; an alignment is not a new feature-selection exercise.

### Maintaining an unmerged pull request

An exclusively owned, unmerged PR branch is mutable review history, not permanent product history. Within an authorized PR-maintenance task, rebase it onto current `main` when integration requires it; do not merge `main` into it or routinely replace the PR merely to retain its old commit IDs.

1. Confirm the PR is unmerged and the branch has no other writers or dependent branches. Shared or stacked work needs coordination and authorization before rewriting; otherwise leave it unchanged.
2. Fetch the target and record the exact remote PR-head SHA. Preserve the old local head in a backup ref before replaying.
3. Keep generated commits separate, regenerate them against their new parents, and preserve generator/provenance trailers. Run the divergence check and affected checks on the replayed head.
4. Push with an explicit lease: `git push --force-with-lease=refs/heads/<branch>:<observed-sha> origin HEAD:refs/heads/<branch>`. Never use plain `--force` or an implicit lease. If the lease fails, inspect the new remote work; do not simply refresh the lease and retry.
5. Treat prior CI and approvals as stale after rewriting. Requalify and review the new head before marking it ready. Rewriting a topic branch does not authorize merging or releasing it.

### Prepare an intake

1. Record the current Scient `main` SHA, the accepted upstream commit in `scient.json`, the target release tag and its resolved full commit SHA. Fetch the target into `refs/upstream-tags/`, not Scient's product tag namespace. Confirm `origin` is ScientFactory and `upstream` is the official OMP repository with a disabled push URL.
2. Use dedicated clean replay and integration worktrees outside any running app's checkout. Leave live profiles, credentials, sessions and unrelated dirty work alone. Freeze the target for this intake even if OMP publishes another release during the work.
3. Inventory Scient patches before replay. For the first alignment, use **all** commits from the recorded 18.4.8 base through the frozen Scient `main`, not just `scient/18.4.8`: that historical branch excludes later sign-in metadata, platform-release and isolation-check work. After a completed alignment, use the accepted replay tag's Scient delta from its recorded upstream base, followed by owned commits after the corresponding `sync:` import. Record every patch as retained, adapted or retired, with the reason. Regenerate commits ending in `(generated)` instead of cherry-picking them.
4. Inspect upstream's complete range by history and file scope, then examine affected Scient seams and breaking changes in detail. Record review coverage honestly; a changelog digest is not a correctness audit of every upstream commit. Include new state/environment overrides, discovery, credential storage, RPC commands, session formats and native-build/release changes.
5. Keep a dated intake receipt with the pins, patch inventory, resolutions, commands/results, omissions, Desktop commit, replay commit/tree and eventual PR/merge/release references. Preparation, source qualification, Desktop qualification, merge and publication are separate statuses. Do not advance an accepted checkpoint simply because a release was fetched.

### Replay and import

Build a candidate branch from the pinned upstream commit. Port the generator scripts and their later fixes before the relevant generation step, regenerate identity, adapt hand-written patches in dependency order, and regenerate wording. A blind cherry-pick of every non-generated commit is not sufficient when upstream moved or replaced a subsystem.

Since 18.10.4 a replay has one shape: the generators; the generated identity commit; one commit per active ledger entry, in ledger order, each with `Scient-Divergence: <id>`; the generated wording commit; the generated RPC commit. The next intake replays those contract commits. It does not replay the history that produced them, and a change made after an alignment is folded into its contract's commit. `rename-wording.ts` stops when a listed text disappears: inspect the new source and repair the mapping rather than dropping the check.

Update `scient.json` with the exact upstream pin; the product version is chosen by the release run, not by the alignment. Review inherited workflows as well as source: preserve Scient's release authority and do not activate upstream publication, updater, reporting or repository-management automation. Run the checks below and affected upstream tests; list intentional exclusions and failures rather than claiming the entire upstream suite passed.

Only once the replay candidate is qualified, import its tree into a **clean, disposable integration worktree** based on the frozen Scient `main`:

```sh
# <candidate> is the reviewed replay commit, not a moving upstream branch.
git status --porcelain                    # must be empty; stop otherwise
git read-tree -u --reset <candidate>       # replaces this worktree's index and files
git diff --cached --stat
git commit -m "sync: Oh My Pi <new>"
git rev-parse HEAD^{tree} <candidate>^{tree} # must print identical tree IDs
```

The tree replacement is destructive to uncommitted files; never run it in the primary checkout or an active app worktree. Before opening the PR:
- Check that every commit on `main` after the accepted `sync:` import is in the inventory as retained, adapted or retired. This applies even where upstream changed the same file.
- List the files the import changes that upstream's range did not (`git diff --name-only <main> <import>`, less `git diff --name-only <old upstream> <new upstream>`). Only the intended Scient changes may remain; anything else is a `main` change the replay is missing. This check is partial: it cannot see a missing change in a file upstream also changed, which the inventory covers.

Open the PR from the integration branch. If `main` advances before merge, incorporate those owned changes into the candidate and requalify; do not overwrite them with the older frozen tree.

After acceptance, preserve the exact replay commit under an immutable `omp-sync/v<new>` tag for the next intake and record it with the owned merge commit. Until then it is a candidate branch, not an accepted sync tag. This tree-import method preserves upstream history in the replay ref but **does not add the new upstream commit as an ancestor of Scient `main`**. `scient.json` records the source-content baseline; it must not be presented as a literal Git integration base. Keep the replay ref reachable on the owned remote when delivering the alignment. Do not rewrite existing replay or product release tags.

### Qualification and rollback

- Run the maintained Scient checks and isolation probe against the actual compiled candidate, including new incoming environment/state overrides. Exercise two native builds on the same OMP version to protect content-addressed addon identity.
- Run affected upstream tests for authentication/model discovery, sessions, RPC, worker lifecycle and native loading. Adapt assertions only where Scient deliberately differs. Re-read the target's build scripts and toolchain requirements; the current release's build instructions are not evidence that a newer target builds.
- Against a recorded current Desktop commit and isolated homes, exercise a real turn, Skill loading, MCP use, code execution/artifacts, subagents, background completion, cancellation and continue/resume. Include sign-in listing, sign-out, sign-in completed by another process, custom models and persisted sessions from Scient 0.1.0. Keep external OMP and native Scient running independently. Existing live suites are the starting point, not proof of untested new RPC/UI categories.
- RPC version numbers alone do not establish compatibility. Preserve the deployed Desktop contract or deliver and qualify an explicitly paired host change before distributing the agent. Test the candidate through managed-runtime installation and runtime identity checks, not only a source CLI invocation.
- Separate inherited runtime improvements from new host/UI support. New RPC controls, voice events or Tern/TUI views do not automatically become Desktop features; record the useful host additions separately without making full upstream UI parity a prerequisite for aligning the runtime.
- Complete platform CI and artifact checks before release; publish separately under the release procedure below. Keep the previous binary and a copy of pre-upgrade test state. A source revert or binary downgrade is not a safe persisted-state rollback unless that downgrade has been tested.

### First alignment intake — 2026-10-08

This is a **locally qualified macOS ARM64 candidate, not a merged or published alignment**:

- Owned `main`: `25bce7b1c4094b8fd588327857cea7f7497abc56`; published Scient Agent `v0.1.0`.
- Accepted source baseline: OMP `18.4.8`, `717f97f4d22b3d65c4a4eef6a744255d46f4d1a6`.
- Target observed/fetched: OMP `18.8.4`, `40e9368ef0458fd9073329cdff4174895f91bc6b`, under `refs/upstream-tags/v18.8.4`.
- First replay inventory: 38 owned commits, including three generated commits. Non-generated commits touch 101 paths; 45 of those are also touched upstream. This is review overlap, not a measured merge-conflict count.
- Desktop qualification is frozen at `d263cacbc91a8973dbb3de3c98929e2e8cfafddc`, in a separate test-only checkout with synthetic state.

Adaptations implemented in the candidate:

| Seam | Incoming change and required preservation |
|---|---|
| Sign-in/sign-out | Retained `get_logout_accounts` and account-specific sign-out, and preserved Desktop's `{ type: "logout", providerId }` contract plus Scient sign-in metadata. Both sign-out paths refuse broker-owned credentials. Updated the wire command owner and regenerated its TypeScript, Python, Rust and Go artifacts. |
| Model/session ownership | Retained model-less RPC startup without overriding an explicit missing model. Adapted sign-in refresh to upstream's registry caches and local/broker `revalidate()`, retaining discovered catalogs. Account logout refreshes only its discovery and always reapplies credential hooks. Shared model lookup covers `set_model` and session restore; the disposable 0.1.0 persisted-session proof passed. |
| Native state | Renamed new `PI_NATIVES_DIR` to `SCIENT_AGENT_NATIVES_DIR`; host roots override it in both native loader and shared directory resolver. Global daemon and session-owner paths also honor each host root under XDG. Retained content-addressed loading while adopting upstream's in-memory addon embedding API. Added decoy and two-host regression tests. |
| SDK identity | Moved the Python client's Scient executable default with the upstream relocation to `sdk/python/omp-rpc`. Kept plugin/package/wire identities that are compatibility formats. |
| Build/release | Built the addon with pinned Rust `nightly-2026-10-06` and Bun `1.4.2`, adapting the compile/embedding API without restoring obsolete on-disk generation. Replaced three ungated unstable `map_or_default` calls in `pi-vfs` with equivalent stable expressions. Preserved Scient's six-platform workflow and release authority; no upstream publisher was activated. |

Source replay, native compilation and local source/Desktop qualification are implemented. Results and omissions are recorded below. [Alignment PR #22](https://github.com/ScientFactory/scient-agent/pull/22) is open; the replay branch is reachable on the owned remote. No accepted sync tag, merge or release has been created. The running Scient Agent Review app and its state remain untouched.

The inherited human-written PR-sentence requirement was removed from `CONTRIBUTING.md`, `AGENTS.md` and the PR template. AI-assisted descriptions are allowed with contributor accountability. The broader contribution policy remains for a later Scient-specific review.

#### Patch disposition

Every one of the 38 prior owned commits is accounted for. The 35 non-generated patches remain implemented; eight related model-refresh patches were consolidated for the new registry rather than copied mechanically. Three old generated commits were replaced by fresh output. No inherited execution capability was retired.

| Prior Scient commit | Replay commit | Disposition |
|---|---|---|
| `3d7f0af372` | `5f44b60e41` | Retained generator |
| `cc3f77c252` | `3cd8f9b0bb` | Retained generator |
| `02029f031c` | `ebd2928504` | Retained generator |
| `38a33a6180` | `adac5baad1` | Retained generator |
| `8bb54a64d7` | `16058ddb90` | Retained generator |
| `a508bfce8e` | `3dedfc0bf8` | Retained generator |
| `68a787f969` | `df70c4fb8d` | Adapted native embedding/cache |
| `c8481cc944` | `f765fa1086` | Adapted upstream product services |
| `cd9b01626c` | `229650fc0e` | Retained prompt identity |
| `5f3f6d6520` | `9d9c1be0b8` | Adapted product/root identity |
| `945d731c08` | `b6310ba102` | Adapted guide/isolation/CI |
| `48d1c171f6` | `ae12d1ccf1` | Adapted authoritative host root |
| `6530b80988` | `fe24f51c5d` | Retained launch-only root |
| `26852fcaef` | `3a1007d8dd` | Adapted model-less RPC startup |
| `e23903f51e` | `fba85f9926` | Adapted dual sign-out contract |
| `39018d18e3` | `4f59a9aae9` | Retained sign-out failure reporting |
| `66bf579f0a` | `921e062a27` | Adapted stored sign-in/key metadata |
| `169a90dd39` | `16fadc9197` | Retained broker sign-out refusal |
| `489d51c369` | `e0f6845883` | Retained active-store authority |
| `4dbf8d00bb` | `3a74c9aa77` | Retained shared-store metadata |
| `d090039a59` | `e90f2f0921` | Adapted relocated Python SDK |
| `37af107f0c` | `0c38d77720` | Retained worker product version |
| `e9304567c9` | `e716cfba9c` | Retained wording checks |
| `1ae7672c8f` | `3edc2b8131` | Retained Scient symbol |
| `8cb3166c15` | `4c21c6c468` | Retained owned branch/signing policy |
| `d7b2aac071` | `1829c053dd` | Adapted six-platform release |
| `25bce7b1c4` | `76a7ff129c` | Retained textual shell-environment probe |
| `17b762c73e`, `cd6b9b9aca`, `680d94d9de`, `eaff1658ce`, `1490480ef0`, `60bcddebd8`, `0efc9cd7a5`, `9a22de8fd4` | `8f4d3840f3` | Consolidated credential-aware model refresh; later account logout fix in `ebf2b611df`. |
| `ce474c5892`, `ebb2c264e1`, `c4656a2a71` | `a208f89f23`, `e5b8e79dee` | Regenerated identity and wording. |

Additional fixes cover the incoming native override, global daemon/session-owner XDG isolation, generated sign-in metadata, account logout catalog preservation, portable VFS defaults, native branding expectations and the pinned formatter. Independent source review found three ownership/contract defects; all were fixed and independently re-reviewed. Regression tests also cover discovery rejection after account removal.

#### Local qualification

The delivery rebuild came from clean replay commit `7f21a225cd4a099cc40db7f40a6c3a96fbd492bc`. Its macOS ARM64 binary reports build ID `7f21a225cd4a`, product `0.1.1`, upstream `18.8.4`, RPC `[1,2]`, SHA-256 `802583e42400cb6c09db0a8558fa1c78be5a9c9f6becd84ac66f2ce79c2f6db3`. Compiled isolation, capability/upgrade, nine Desktop live suites, coexistence and managed installation were confirmed against this rebuild. Later changes to this receipt do not alter runtime code. This is an ad-hoc-signed local candidate, not a notarized release artifact.

| Check | Observed result |
|---|---|
| Frozen install, identity/wording generation, TypeScript lint/format and package types | Passed. |
| Rust format/clippy, forced with `CI=1` | Passed using the pinned toolchain. |
| Rust tests, `CI=1 NEXTEST_TEST_THREADS=1 bun run test:rs` | 3,232 passed, 5 skipped; one runnable doctest passed. |
| Utils / native JavaScript packages | 842 passed, 13 skipped / 154 passed, 1 skipped. |
| Affected model/RPC/session seams / auth seams | 861 passed / 56 passed. |
| Focused Skills, eval, delegation and MCP source cases | 130 passed; overlaps some sign-in coverage below. |
| Final sign-in/reload/wire regressions | 26 passed, including remaining-account reprojection, unrelated catalog preservation and rejected-discovery handling. |
| Desktop RPC/session/content controls / orchestration cases | 166 passed / 159 passed. |
| Nine actual-binary Desktop suites | Final serialized confirmation: 22 passed using `vp test run --no-file-parallelism`. Covers custom models/refresh/barrier, Scient MCP and authority, native delegation, background wake/Stop/message, fork/restart and large image/frame handling. |
| Scient identity/state/sign-in and stock OMP coexistence | 7 passed, 1 real-model case skipped; includes six conversations per product, independent stop and no remaining child processes. |
| Desktop managed-runtime/connection/driver checks | 44 passed, including actual candidate checksum, materialization, identity smoke, RPC-v2 qualification and activation. Only download was supplied locally. |
| Compiled startup isolation probe | Passed; contacts are reported, not claimed absent. |
| Maintained compiled capability/upgrade probe | Passed: native Skill text reaches the model, JavaScript computes 42, shell produces an artifact, two children overlap and complete, published 0.1.0 sessions reopen and continue. Pre-upgrade snapshot rollback passed. |

Counts are per suite and must not be summed as unique coverage. Desktop qualification uses the frozen base above plus **test-only** changes through `8999349da26c84c6b4601264c5c6d829bfb697ec` on `qualify/scient-agent-omp1884-20261008`; production Desktop code is unchanged. The fixtures supply a guarded empty app-owned-child Stop obligation, ephemeral custom-model endpoints, explicitly configured uncalled models, and a local-download/real-managed-qualification case. The endpoint assertions check actual POST path, model, streamed request, synthetic authorization and user text; managed installation checks the selected version as well as executable bytes and process admission, with scoped cleanup on Effect failure/interruption. Both strengthened files pass all 14 cases; the final scoped managed file passes all 10 cases. The local managed artifact proves installation/qualification behavior, not a published catalog's checksum provenance or a real release download.

The Scient-owned delta from the pinned upstream and the Desktop test delta pass `git diff --check`. The whole source import still reports inherited whitespace in `crates/pi-builtins/src/{host,tail}.rs` and context lines inside a Bazel patch; the same warnings exist in the raw upstream intake. These upstream files were left intact rather than altering patch semantics or adding unrelated formatting to the alignment.

Failure history remains part of the evidence: the old Stop fixture failed identically on published 0.1.0 because a mock method was absent; repaired baseline and candidate pass. Two prior live cases required an unavailable Ollama model; their registration/refresh/adapter assertions now use a loopback SSE stub. Credential-free setup/coexistence needed explicit model configuration. Initial native timestamp and Desktop process timeouts passed on focused reruns and complete confirmation runs. The delivery parallel run had two eight-second startup-deadline failures, followed by extra shutdowns from session-open retries; all nine suites passed in a serialized confirmation without changing the deadline or shutdown assertions. The separate twelve-conversation coexistence/load case passed; it does not erase those parallel-suite failures or qualify startup under arbitrary machine load. Parallel Rust desktop-input tests contended on their real machine-global lock; serial qualification passes without weakening it. Logs from this run are local under `/tmp/scient-agent1884-qualification.tKoGnA`; the repeatable compiled proof is [capability-check.ts](scripts/scient/capability-check.ts).

This is not a complete correctness/security audit of all 2,093 incoming commits. Real hosted-model/OAuth completion, Python runtime provisioning, Electron visual acceptance, Linux/Windows/Intel-macOS execution and signed/notarized artifacts were not performed during local qualification. New upstream RPC categories are inherited, not automatically exposed in Desktop. Directly running 0.1.0 against upgraded state was **not** qualified: use the retained pre-upgrade snapshot for rollback. No accepted sync tag, merge or publication has occurred, and no running app/profile was restarted or migrated.

Hosted six-platform build/isolation CI passed on PR #22 head `5ef8984870d64afdfb24f2286d76b1ecb9ccab5e`: all six "Build and check" jobs succeeded in [run 37784901473](https://github.com/ScientFactory/scient-agent/actions/runs/37784901473). The initial Linux ARM64 failure came from requiring `logs/` before the lazy logger emitted a record. The corrected probe permits quiet startup while retaining required-state, home, decoy and OMP checks; the two-host XDG regression also checks the resolved log path. Release-tag signing/notarization and draft release were skipped in this PR run and remain unqualified.

Review of that head found that OMP 18.8.4's `scripts/ci-macos-sign.sh` now signs on Linux with a pinned `rcodesign` and exits on macOS, where Scient's workflow called it, so every release tag would have failed to sign. The workflow now runs upstream's script unchanged on Linux, ad hoc on every run, and checks the signed bytes on macOS (see Release).

### Second alignment intake — 2026-10-15

This is a **replay built and checked locally, not a merged, tagged or published alignment**:

- Accepted source baseline: OMP `18.8.4`, `40e9368ef0458fd9073329cdff4174895f91bc6b`, from [PR #22](https://github.com/ScientFactory/scient-agent/pull/22) and its replay.
- Target: OMP `18.10.4`, `687892d1046ecaf18829b45f5b86928a308258f4`, under `refs/upstream-tags/v18.10.4`: 1,734 upstream commits after 18.8.4. Product version `0.1.1`.
- Inventory: the 44 commits of the 18.8.4 replay after its upstream base, and the owned commits after its import: the quiet-startup test, signing on Linux, and the divergence checker.

The replay has the shape described under "Replay and import": 15 commits, of which three are generated. Each hand-written commit is one ledger entry, and every hand-written change in an Oh My Pi file sits in a marker block or a ledger registration.

Adaptations to 18.10:

| Seam | Incoming change and what Scient keeps |
|---|---|
| Native addon cache | 18.10 embeds each addon as a zstd frame. The build id hashes the uncompressed addons, so each build still loads only its own. |
| Shared workers | 18.10.0 added a shared embedding server (mnemopi), reused while its launch tag matches. Its tag carries the product version, as the tiny model worker's does, and its socket and tag variables have `SCIENT_AGENT_*` names. |
| Sign-ins | The sign-in re-projection is rebuilt on 18.10's model finalization, so runtime model modifiers and catalog metrics survive it. Cloudflare Workers AI (18.9.2) is classified as a key sign-in, and a test now fails when an upstream custom sign-in hook is left unclassified. |
| Sign-in page | 18.10.4 serializes the page's state against injected markup. Scient's symbol and colors are added to Oh My Pi's template the same way, with replacer functions, and the template file stays as upstream wrote it. |
| Updates | One constant, `SELF_UPDATE` in `packages/coding-agent/src/scient/updates.ts`, stops the startup update check, instead of an edit at each caller. |
| State names | Windows pipe names in either escaping and relocated sockets under `/tmp/omp-*` carry the product's name. Rust files the generator changes are formatted with rustfmt. |
| Wording | The terminal notification title (18.10) names Scient Agent. |

#### Patch disposition

Every prior commit is carried by a contract commit; none was retired.

| Prior Scient commits (18.8.4 replay, then `main`) | Contract |
|---|---|
| `5f44b60e41`, `3cd8f9b0bb`, `ebd2928504`, `adac5baad1`, `16058ddb90`, `3dedfc0bf8`, `e716cfba9c` | Generators (`GEN-IDENTITY`, `GEN-WORDING`) |
| `a208f89f23`, `e5b8e79dee` | Regenerated identity and wording |
| `0c88f5ca17` | `SA-POLICY`; the incoming native-state override's name moved into the identity generator |
| `9d9c1be0b8` | `SA-PRODUCT`, with its root and reporting parts in `SA-ROOT` and `SA-SERVICES`; its names, and the relay's port, are the identity generator's |
| `ae12d1ccf1`, `fe24f51c5d`, `e2a2ea4d83`, `cb1f4ab4ba`, `5ef8984870` | `SA-ROOT` |
| `df70c4fb8d` | `SA-NATIVE-CACHE` |
| `f765fa1086` | `SA-SERVICES` |
| `3a1007d8dd` | `SA-RPC-START` |
| `fba85f9926`, `4f59a9aae9`, `921e062a27`, `16fadc9197`, `e0f6845883`, `3a74c9aa77`, `8f4d3840f3`, `ebf2b611df` | `SA-AUTH`; the root, build and release parts of `8f4d3840f3` are in `SA-ROOT`, `SA-BUILD` and `SA-RELEASE`, and its RPC clients are regenerated |
| `e90f2f0921` | The identity generator (the client's default executable) and the wording generator (its README) |
| `0c38d77720` | `SA-WORKER` |
| `3edc2b8131` | `SA-BRAND` |
| `229650fc0e` | The wording generator's labels |
| `73907cde58`, `700c489105` | `SA-BUILD` |
| `b6310ba102`, `4c21c6c468`, `1829c053dd`, `76a7ff129c`, `b1883a7ab1`, `d0bd8b236f`, `d2d198d241`, `b077dd9a4d`, `7f21a225cd`, `25ccdbbc21`, `1d9c15fabd`, `f183ff3b25`, `07fe6ad967`, the divergence checker | `SA-RELEASE` |

#### Separating Scient from Oh My Pi — 2026-10-16

Before this alignment was merged, its replay was rebuilt to take Scient as far out of Oh My Pi's files as it goes, and "Keeping Scient's changes apart" above was rewritten as the rules this followed:

- **Names became generated.** Most of the hand edits only put Scient Agent's name where a program reads it: the executable and its build outputs, process, log and helper names, XDG and temporary folders, service and client names, the browser relay's port and tab group, the Python client's default. They are rules in `rename-identity.ts` now, and the tests that expect those names change with them. Hand edits that the wording generator already produced (session and model hints, the license title, process titles) were dropped. The prompts' Scient wording and the Python client's README are wording labels. `SA-RELAY`, `SA-SDK` and `SA-PROMPTS` needed no hand-written change after that and left the ledger: what they kept true is now the generators' contract.
- **Logic moved into Scient's files.** The host root's rules (`utils/src/scient/root.ts`), the product version (`utils/src/scient/product.ts`), the native build cache (`natives/native/scient/build-cache.js`), sign-in listing and RPC sign-out (`coding-agent/src/scient/`), worker tags, the update switch, and the sign-in page's branding (`ai/src/scient/callback-page.ts`) are Scient's modules. The Oh My Pi files keep an import and a call: `rpc-mode.ts`'s logout is two lines instead of twenty, the native loader is three hooks instead of eight, and the sign-in page's HTML template no longer changes at all.
- **The build id moved out of Oh My Pi's build scripts.** Scient's workflow stamps it into `coding-agent/src/scient/build-id.ts`; four build scripts and two of their tests no longer change.
- **Scient's README is `.github/README.md`**, which GitHub shows; Oh My Pi's `README.md` stays as written instead of being replaced at every alignment.
- **Scient's tests left Oh My Pi's test files.** Five of Oh My Pi's tests change by hand. Four are under `SA-SERVICES`: they assume that issue reports are on by default or that `update` runs the self-updater. One is under `SA-PRODUCT`: it expects the User-Agent to carry the package's version.
- **The generators skip Scient's own files**, which say what they mean (some name Oh My Pi on purpose).

| | Before | After |
|---|---|---|
| Oh My Pi files with hand-written changes | 98 | 40 |
| Lines those changes add / remove | +1,104 / −1,002 | +341 / −76 |
| Marker blocks / lines inside them / files | 233 / 706 / 92 | 81 / 194 / 40 |
| Oh My Pi files with more than one contract's hooks | 2, with three contracts each | 2 (`dirs.ts`, `main.ts`), with two each |
| Replay commits (generated) | 18 (3) | 15 (3) |

Behavior is unchanged except where this list says otherwise:

- Oh My Pi's tests of the desktop notifier and the report bundle's logs had failed on the earlier replay: hand edits renamed what the code writes, not what the tests expect. The generators now rename both, and they pass.
- The pattern that prunes old daily logs matches Scient Agent's old logs, not Oh My Pi's: the logs directory is Scient's.
- Without a host-assigned root, the agent's own user config (commands, rules, MCP servers) is found where Oh My Pi finds it, `~/.scient-agent/agent` or a profile's, not under `SCIENT_AGENT_DIR`; under a host root it is the root's, as before. The broader rule changed behavior no host relies on, and failed Oh My Pi's test of that lookup whenever an earlier test had left `SCIENT_AGENT_DIR` set.
- The native loader no longer looks for an addon in `~/.local/share/scient-agent`. A compiled binary loads only the addon it embeds, so that candidate was never reached in a shipped build; a source checkout loads upstream's candidates.
- The natives folder no longer follows `SCIENT_AGENT_CONFIG_DIR`. Without a host root or `SCIENT_AGENT_NATIVES_DIR`, a compiled binary run with `SCIENT_AGENT_CONFIG_DIR=.custom` used to extract its addon under `~/.custom/natives`; it now extracts under `~/.scient-agent/natives`, as upstream's loader does with its own name. A host root and `SCIENT_AGENT_NATIVES_DIR` decide the folder as before.
- The startup update setting reads "Check for Scient Agent updates on startup", as the wording generator writes it; the check itself stays off.

Fixes that Oh My Pi itself needs, to propose upstream so their hooks can go: account sign-out refreshes every provider's catalog, not only the signed-out one (`SA-AUTH`, `logout.ts`); the native loader's own natives folder ignores the config folder override that `dirs.ts` honors.

#### Local checks

On Windows, against the separated replay:

| Check | Observed result |
|---|---|
| Divergence check in replay mode | Passed. 15 commits checked; each of the 3 generated commits matches its generator's output exactly. Footprint: 81 marker blocks, 194 lines, in 40 Oh My Pi files. |
| The checker's and generators' own cases (`bun test scripts/scient`) | 64 passed. |
| Identity and wording checks; `check:ts` (lint, format, types of every package) | Passed, with no lint warnings. |
| Scient's own tests (`test/scient/` in utils, natives, coding-agent and ai) | All passed. |
| Oh My Pi's `utils`, `natives`, `tui` and `ai` suites, against untouched 18.10.4 | `utils` and `natives`: no failure untouched 18.10.4 lacks. `tui`: the same five Windows failures as 18.10.4. `ai`: seven files that failed only on Scient's tree (User-Agent, gateway attribution, broker usage) pass now; the rest were timeouts that pass alone. |
| Oh My Pi's `coding-agent` suite (18,029 tests), against untouched 18.10.4 | Before the fixes below, 286 failed on Scient's tree and 239 on 18.10.4. Every test that failed only on Scient's tree was rerun file by file after them: each passes, or fails the same way on 18.10.4 (Windows symlinks, a git push that times out, timing). One was missed: the settings sidebar test, which assumes issue reports are on. Linux CI caught it. |

The comparison found what CI had never run: Scient had renamed things in code that Oh My Pi's tests still expected under the old names (log files, the desktop notifier, Hindsight banks, `local://` folders, the run-status record, completions, the updater's binaries), and three tests assert defaults `SA-SERVICES` changes on purpose. The generators now rename both sides, those three tests change in marked `SA-SERVICES` blocks, the user-config hook only applies under a host root, and the identity generator leaves alone the SSH control-path test, whose example paths are measured byte by byte. Oh My Pi's TypeScript tests now run in CI on Linux, as upstream's CI ran them.

That CI's first run found what Windows cannot run. Several Linux and macOS tests still expected Oh My Pi's folder and executable names: XDG data and cache folders, the shell-snapshot folder, the extension cache and a build-service update. Mnemopi's request test expected Oh My Pi's User-Agent, homepage and title. The generators now rename these too. Mnemopi's User-Agent expectation changes in a marked `SA-PRODUCT` block, because the version it reports is Scient's on purpose. The settings sidebar test turns issue reports on before it starts, in a marked `SA-SERVICES` block.

Review then found four tests that passed but had stopped testing what they meant to. Three report-bundle tests created `XDG_STATE_HOME/omp`, so on Linux and macOS they fell back to the real `~/.scient-agent` and wrote their logs there. A descriptor test looked for a leaked `omp.<day>.<pid>.log`, a name no log has anymore. Both now follow the generators, and so do the comments and docs that name log files.
An independent review of the replay, contract by contract against upstream's 18.9 and 18.10 changes, found one defect and four smaller issues. All were fixed:

- Marker lines had been placed inside the macOS callback application's `Info.plist` template, a Rust raw string, and would have been written into the plist. The application's name there is wording, so the wording generator now writes it, and no hand-written change remains in the template.
- The wording generator had renamed a pattern that matches a worker's `omp … listening on` readiness line. Patterns that match those lines now keep their spelling, as the lines do.
- The MLX title worker's launch tag now carries the product version, like the other shared workers.
- Upstream's release-script tests now pass: their asset-name checks use Scient Agent's names. (Since the separation below, the build id is stamped outside Oh My Pi's build scripts, and the compile probes are as upstream wrote them.)
- The test that every upstream custom sign-in hook is classified now reads the catalog's compiled hooks rather than the rule files' text.

A second review of the fixed replay found three more issues. All were fixed:

- The wording generator had renamed the message that marks a turn whose process died. Restore finds that record by its exact text, so a session carried over from a stock `omp` could not be restored. The message keeps upstream's spelling, so either agent's sessions restore in the other.
- Oh My Pi's Nix packaging still installed `dist/omp`, wrote settings to `~/.omp` and exported `OMP_*` variables, which Scient Agent ignores. Scient does not publish a Nix package, so the packaging is removed under `SA-RELEASE`. Upstream's `gen:nix` script, a comment and one sentence in `docs/local-models.md` still mention it.
- A session-archive error had renamed the manifest field it asks for. It names `omp`, the field's real name, again.

Not run yet:

- Rust checks and tests.
- The compiled isolation and capability checks.
- Desktop qualification against an 18.10.4 binary.
- The six-platform CI, which runs on the alignment pull request.

### Third alignment intake — 2026-10-17

This is a **replay built and checked locally, not a merged, tagged or published alignment**:

- Accepted source baseline: OMP `18.10.4`, `687892d1046ecaf18829b45f5b86928a308258f4`, from [PR #24](https://github.com/ScientFactory/scient-agent/pull/24) (`main` `3634cdb818`, tag `omp-sync/v18.10.4`).
- Target: OMP `18.11.3`, `96894a6147d8cc64b7e00ad3a7d7178fd93b9531`, under `refs/upstream-tags/v18.11.3`: 1,290 upstream commits after 18.10.4, changing 910 files. Product version stays `0.1.1`, which is not released yet.
- Inventory: the 15 commits of the 18.10.4 replay. Nothing was committed to `main` after its import.
- Integration: [PR #25](https://github.com/ScientFactory/scient-agent/pull/25). Its sync commit's tree equals the replay's, on `origin/replay/omp-v18.11.3`.

This is the first alignment after the separation, and it was measured:

- **Replay.** The generators applied; identity regenerated with no stale rule; all 11 contract commits applied without a conflict; wording regenerated with no stale text; the RPC clients regenerated. Upstream changed 7 of the 40 Oh My Pi files that carry Scient's hooks, with one to three commits each.
- **Time.** About seven minutes from a fresh worktree (`bun install` took one minute) to the assembled replay, timed on this Windows machine. Most of it was the identity generator. Reviewing upstream's range took longer than the replay did.
- **Against the old shape.** The pre-separation replay (`b7070614a2`) and the separated one were each replayed onto 18.11.3 the same way, in scratch worktrees:
  - each non-generated commit was cherry-picked, taking the commit's side of any conflict;
  - each generated commit was replaced by its generator's output.

  The pre-separation replay conflicted in two commits, in the root `README.md` and the native loader, one hunk each. The separated replay conflicted in none. Neither generator found a stale rule, but only the separated identity generator checks for one. This upstream range seldom touched Scient's seams, so the difference is real but small.
- **Footprint.** 82 marker blocks, 196 lines, in 41 Oh My Pi files. The 18.10.4 replay had 81, 194 and 40. The difference is one hook into upstream's new native fallback test (below).

A clean replay is not a reviewed one. Reviewing upstream's range for Scient's seams found:

| Seam | Incoming change and what Scient does |
|---|---|
| Native addon cache | 18.11 extracts only the selected addon. A modern addon that fails to load now falls back to the baseline one. `SA-NATIVE-CACHE` emptied a compiled binary's candidates, which already suppressed that fallback in 18.10.4. `withBuildCache` now keeps upstream's candidates inside the build's own folder, so the fallback works and never reaches an addon outside the build. The change is in Scient's file. Upstream's new test of this fallback compiles a probe binary and reads the version's folder. A marked `SA-NATIVE-CACHE` line points it at the build's folder inside it, and the test passes, which the old empty candidate list would not. |
| Browser uploads (new) | Upload staging folders in the temporary directory are swept once their process is gone. They are `scient-agent-uploads-*` now (an identity rule), so the two products never sweep each other's. |
| Auth gateway clients (new) | `auth-gateway serve --clients=<file>` admits scoped client tokens. The help's example file is `/etc/scient-agent/gateway-clients.json` (an identity rule), not Oh My Pi's. |
| Session build stamps (new) | Session files record the upstream package version and, from a source checkout, its commit. This is inherited as is. Recording Scient's product version and build id instead would be a new `SA-PRODUCT` hook, left for a deliberate decision. |
| Sign-ins | SambaNova (new) is a key sign-in. Scient's test that fails on an unclassified sign-in passes. |

Left as upstream wrote them: `OMP_BUILD_LABEL`, a cosmetic label like `OMP_LOG_LEVEL`; new temporary folder prefixes in tests; Tern view roles.

The three `KNOWN_FAILURES` recorded for 18.10.4's commit lapsed with this alignment. Linux CI then failed two of Oh My Pi's buckets:
- `native`: upstream's new native fallback test, fixed with the hook above.
- `coding-agent-native`: two browser tests.

The `coding-agent-native` bucket was then run on untouched 18.11.3 and on Scient's replay. Each tree was run as CI runs it, on the same runner type with natives built the same way, and a test counts if it failed in a run. The Scient runs include every CI run of this PR up to sync commit `78836421ce`:

| Test | Untouched 18.11.3 | Scient's replay |
|---|---|---|
| "cancels an inline worker's run whose renderer crashed …" | 4 of 10 | 11 of 14 |
| "does not rerun a call detached before its code started …" (relay) | 3 of 10 | 10 of 14 |
| "closes a reattached headless tab's page when the tab is released" | 1 of 10 | 0 of 14 |
| "re-reads an archive rewritten in place …" | 1 of 10 | 3 of 14 |

Each fails on untouched 18.11.3, so each is listed for 18.11.3's commit. Scient's rates for the two browser tests were higher (one-sided Fisher p ≈ 0.07 and 0.06). One difference between the trees was known: Scient's own test files put 950 files in this bucket against 946. That moves every chunk boundary after them, and so which chunks run side by side.

The difference was settled by running both trees on identical chunks. With `packages/coding-agent/test/scient` removed in the probe, both trees printed the same 95-chunk plan (the plan's SHA-256 matched). Each tree then ran the bucket 8 times:

| Test | Untouched 18.11.3 | Scient's replay |
|---|---|---|
| "cancels an inline worker's run …" | 7 of 8 | 7 of 8 |
| "does not rerun a call detached …" (relay) | 3 of 8 | 2 of 8 |

The rates match, so the earlier difference came from how the chunks fell, not from Scient's code, whose changes in these files only reword messages. A crash test that failed 7 times in 8 on untouched upstream is upstream's to fix.

Observed failures of the two browser tests all came in four-way bucket runs. In 20 runs of each test's chunk alone, on both trees and with both chunkings, the probe saw no failure of either test. That probe recorded only whether each target failed, so it shows less than it might.

In the identical-chunk runs, other tests failed once each. `interactive-terminal-e2e` and `browser-nav-frames-dialogs` failed on untouched upstream only, and `browser-open-options` on both trees. `bash-job-lifecycle` (a 3-second signal watchdog, in a file Scient does not change) and a setup hook in `tools/gh.test.ts` (renames only; on a runner that ran about 60% slower than the others) failed on Scient's tree only, once each. None of these is listed. A listed entry needs a failure seen on untouched upstream, and these occurred too rarely to justify it.

#### Local checks

On Windows, against the replay:

| Check | Observed result |
|---|---|
| Identity and wording checks (`--check`) | Passed. |
| The checker's and generators' own cases (`bun test scripts/scient`) | Passed. |
| `check:ts`: lint, format and types of every package | Passed, with no lint warnings. |
| Divergence check in replay mode | Passed. 15 commits checked; each of the 3 generated commits matches its generator's output exactly. Footprint: 82 marker blocks, 196 lines, in 41 Oh My Pi files. |
| Scient's own tests (`test/scient/` in utils, natives, coding-agent and ai) | All passed. Rust cannot be built on this machine, so they ran against the 18.10.4 Windows addon. Scient's tests use none of 18.11's new native functions. |

Not run locally: Rust checks and tests, the isolation check, and Oh My Pi's suites. CI builds and checks the six platforms, runs the isolation check on each, and runs Oh My Pi's TypeScript suite on Linux.

#### Compiled qualification

Against PR #25's CI build for Windows x64:
- binary sha256 `03b26e0929…`;
- `--runtime-info` reports product `scient-agent`, version `0.1.1`, upstream `oh-my-pi` 18.11.3 `96894a6147`, RPC protocols 1 and 2.

The previous binary was the published v0.1.0 for Windows x64.

| Check | Observed result |
|---|---|
| `capability-check.ts`, candidate after v0.1.0 | Passed every case: the v0.1.0 session resumed and continued, the pre-upgrade snapshot rolled back, the native Skill's text arrived, JavaScript eval computed 42, the shell artifact was written, and two overlapping children completed. |
| The same check, v0.1.0 as both binaries | Passed. |
| Scient Desktop's Scient Agent live suite (`ScientAgent.live.test.ts`, Desktop `origin/main` `5c94afd238`, with a stock `omp` 18.11.3 beside it; no model turn) | Candidate and v0.1.0 gave identical results: 2 passed (sign-in listing and flow; each product refuses the other's executable), 5 failed the same assertions, and the model turn was skipped (no model was configured). The failures: the provider status reads `warning`; a `.bun` folder appears in the test's home, outside the assigned root; the stock `omp` RPC process exits on start, so the coexistence and load cases do not finish. No failure is specific to the candidate. Their causes are not confirmed, and a defect shared with v0.1.0 would look the same. |

The capability check had last passed for v0.1.0. Its first run against 18.11.3 failed in the native phase. Since 18.10 a subagent has no `yield` tool and returns its final answer instead, and the check had recognised a subagent by that tool. It now recognises one by the assignment in its first message, and uses `yield` only where a subagent offers it. The check passes against both v0.1.0 and the candidate. Its first runs were on a heavily loaded machine, where the JavaScript worker missed its 5-second timeout. Without that load it passed every time.

Desktop takes a release only after its own catalog qualification. On six platforms that qualification checks `--runtime-info`, the RPC v2 handshake and `get_state`. Desktop accepts any Scient Agent 0.x built on Oh My Pi 18.x (18.2.8 or later) that offers RPC v2, so 0.1.1 needs no Desktop change.

That catalog check covers identity, not behavior. The Desktop qualification under "Qualification and rollback" is not yet complete for 0.1.1. It still needs a real turn, cancellation, background completion, coexistence with a stock `omp`, and a managed installation, plus an explanation of the five failures above.

### Fourth alignment intake — 2026-10-18

Scient Agent 0.1.1 was not released on 18.11.3. Oh My Pi published 18.12.0 and 18.12.1 while it was being qualified, so 0.1.1 ships on 18.12.1 instead.

- Accepted source baseline: OMP `18.11.3`, `96894a6147d8cc64b7e00ad3a7d7178fd93b9531`, from [PR #25](https://github.com/ScientFactory/scient-agent/pull/25) (tag `omp-sync/v18.11.3`).
- Target: OMP `18.12.1`, `291e055836c210f314af3f73f53244e8e9d09de8`, under `refs/upstream-tags/v18.12.1`. That is 228 upstream commits after 18.11.3, changing 438 files.
- Inventory: the 15 commits of the 18.11.3 replay, plus the two commits merged to `main` after its import ([PR #26](https://github.com/ScientFactory/scient-agent/pull/26): the capability check's subagent fix and its receipt). Both were folded into `SA-RELEASE`.
- Integration: [PR #27](https://github.com/ScientFactory/scient-agent/pull/27). Its sync commit's tree equals the replay's, on `origin/replay/omp-v18.12.1`.

The replay:
- **Generators.** Identity regenerated with no stale rule (552 files), and wording with no stale text (423 files).
- **Contract commits.** All 11 applied without a conflict.
- **Time.** 4.5 minutes, after a 77-second `bun install`.
- **Hooked files.** Upstream changed 4 of the 41 Oh My Pi files that carry Scient's hooks. Each hook still does what its contract says.
- **Footprint.** Unchanged: 82 marker blocks, 196 lines, in 41 files.

The replay was first assembled from the `omp-sync/v18.11.3` tag alone. That would have reverted PR #26 when imported, because PR #26 landed on `main` after the tag. The first compiled capability-check run caught it: it was still running the old check. "Replay and import" now lists the files an import changes beyond upstream's range before the PR opens.

Reviewing upstream's range for Scient's seams found nothing to adapt. Inherited as is:

| Change | Why Scient inherits it |
|---|---|
| `PI_REQUEST_COMPRESSION` replaces `PI_CODEX_ZSTD` | A behavior toggle, not a state selector. Scient renames only selectors. |
| Connection warm-up | A credential-less `HEAD` to the selected model's own endpoint, throttled per host. It never probes custom providers, gateways or local servers, and never contacts an Oh My Pi service. |
| `ThinkingContent.narration` on the RPC wire | Additive; the protocol stays v2. Desktop's tolerant decoder ignores it and shows such blocks as thinking, as before. |
| Eval `display()` removed; advisor concerns continue a finished run by default | Agent behavior, inherited like the rest of the agent loop. |
| Tern roles `omp.advisor.*`, `omp.tool.eval.*` | Left as upstream wrote them, like the other Tern roles. |
| SSH `ControlPath` from `~/.ssh/config` | Oh My Pi's own sockets stay under `getSshControlDir()`, which `SA-ROOT` places under Scient's root. |

**Known failures.** The 18.11.3 entries lapsed. Oh My Pi's six buckets were then run untouched on 18.12.1, on Scient's runner type and concurrency: `coding-agent-native` 6 times, `coding-agent-runtime` and `coding-agent-ui` 3 times each, the others twice. Five tests failed:

| Test | Untouched 18.12.1 | Scient, first CI run |
|---|---|---|
| "cancels an inline worker's run whose renderer crashed …" | 5 of 6 | failed |
| "does not rerun a call detached before its code started …" (relay) | 2 of 6 | passed |
| "re-reads an archive rewritten in place …" | 2 of 6 | failed |
| "keeps firing #onBranchChange across consecutive branch switches" | 1 of 6 (30 s timeout) | passed |
| "renders parent lineage with bash-style tree connectors" (agent hub) | 1 of 3 (`coding-agent-ui`) | passed |

Each is listed for 18.12.1's commit. The status-line test had also failed once on Scient's CI for 18.11.3. "closes a reattached headless tab's page" did not fail in those six runs, so it was dropped. Scient's first CI run failed only in listed tests.

The `v0.1.1` tag's CI run (39137517773) then failed in that dropped test. Rerunning the failed job passed, and the release was drafted from that run. The `coding-agent-native` bucket was then run 10 more times on untouched 18.12.1:

| Test | Untouched, 10 more runs | Untouched, all 16 |
|---|---|---|
| "cancels an inline worker's run whose renderer crashed …" | 8 | 13 |
| "does not rerun a call detached before its code started …" (relay) | 3 | 5 |
| "re-reads an archive rewritten in place …" | 3 | 5 |
| "closes a reattached headless tab's page when the tab is released" | 2 | 2 |
| "does not call a cancelled run's page listeners for the requests the cancel stops" | 1 | 1 |
| "keeps firing #onBranchChange across consecutive branch switches" | 0 | 1 |

The two tests failing in this probe, and not listed, are now listed: the headless-tab test, and a browser cancellation test that hit its 30-second timeout. Six runs were too few to judge a test that fails about one time in eight.

**Release.** `v0.1.1` was published from that run's draft, which held all six executables, each with its `.sha256`. Before publishing, the released Windows x64 executable was checked separately from the PR build qualified above:
- its SHA-256 (`3238a3f187…`) matches its checksum file;
- `--runtime-info` reports 0.1.1 on Oh My Pi 18.12.1, build id `0aff6a650899` (the `main` commit);
- `capability-check.ts`, run after v0.1.0, passed every case.

#### Local checks

On Windows, against the replay: identity and wording `--check`; the checker's and generators' own cases (64); `check:ts` (its one lint warning is in an upstream test, `packages/ai/test/anthropic-signature.test.ts`); the divergence check in replay mode; and Scient's own tests in utils, natives, coding-agent and ai, run against the 18.11.3 Windows addon. All passed. Not run locally: Rust, the isolation check and Oh My Pi's suites, which CI runs.

#### Compiled qualification

Against PR #27's CI build for Windows x64:
- binary sha256 `5c383c65b5…`;
- `--runtime-info` reports product `scient-agent`, version `0.1.1`, upstream `oh-my-pi` 18.12.1 `291e055836`, RPC protocols 1 and 2.

The previous binary was the published v0.1.0 for Windows x64.

| Check | Observed result |
|---|---|
| `capability-check.ts`, candidate after v0.1.0 | Passed every case: the v0.1.0 session resumed and continued, the snapshot rolled back, the native Skill's text arrived, eval computed 42, the shell artifact was written, two overlapping children completed. |
| The same check, v0.1.0 as both binaries | Passed. |

Desktop was qualified at `origin/main` `172f8a8099`, plus [Desktop PR #583](https://github.com/ScientFactory/scient-desktop/pull/583), which changes only tests. Coexistence ran beside a stock `omp` 18.12.1. Every Scient Agent and Oh My Pi live suite was run against the candidate. The same suites were run on 18.11.3's build the day before, and each failure there was rerun against v0.1.0.

Desktop PR #583 fixes two test bugs:
- **Subagent detection.** Desktop's subagent cases first failed against the candidate and passed against v0.1.0; stock `omp` 18.11.3 failed them the same way. The test recognised a subagent by its `yield` tool, which subagents lost in 18.10. That is the same bug PR #26 fixed in the capability check.
- **Real-turn cleanup.** The real-turn tests deleted their root before their scope closed, so closing it failed with `NotFound` on the session's backlog folder, on both builds, after every check had passed.

**Model turns.** With a small local model the real turns did not test the agent:
- With `ollama/qwen2.5:3b` the candidate's final answer was a tool call written out as text, for a file nobody asked for. On v0.1.0 the turn timed out.
- With `qwen3:4b` the first answer had not arrived after ten minutes.
- Ollama ran on CPU with its default 4,096-token context (seen for `qwen3:4b`). The agent's first request to a scripted model was 29 KB, so the prompt may not have fit. That explanation is suspected, not shown: no token count or truncation was measured for either Qwen run.

The model was then replaced with a scripted local stand-in on Ollama's port: it writes `answer.txt` with `42`, then replies with the requested text. On both builds:
- `OmpRealSmoke`'s real turn and resume pass.
- `ScientAgent.live.test.ts`'s real turn passes: the exact answer, only `answer.txt` in the project, resume, and Oh My Pi refusing to resume it. It passes when its home check also ignores `.bun` (below); that run's edit was local and not committed.

A hosted model's judgement was not exercised.

| Area | Candidate |
|---|---|
| Passed | Sign-in listing and flow; identity refusal both ways; the Scient extension, its essential tools and awareness; a subagent using Scient tools, and a wrong echoed result rejected; shell and file inputs; Stop and process loss for foreground tools; background continuation and a message sent while a job waits; models; custom models (the refresh barrier, every API format, keys kept out of events); fork and images; MCP authority; a scripted real turn and its resume, in both real-turn suites. |
| Failed, and the same on v0.1.0 | A `.bun` folder in the agent's home, outside the assigned root. This is Bun's runtime transpiler cache, written when the agent loads a large `--extension`; stock `omp` writes it too. Desktop should point `BUN_RUNTIME_TRANSPILER_CACHE_PATH` into the agent's root. Also failed: Stop on a waiting native job (Desktop's stub throws `Unimplemented method "stopDelegatedTasks"`), and the history count in fork continuity's context handoff, before its restart is reached. |
| Failed because of the Windows test setup | The load case (`pgrep`) and the shell-credentials case (`ps -E`); two custom-model cases that need `gemma4:12b-it-qat`, which this machine cannot run. |

No candidate-specific regression was found. Fork continuity across a process restart is not covered by this run, because the test fails earlier on both builds. A managed installation through Desktop's catalog follows publication: its automation qualifies `--runtime-info`, the RPC v2 handshake and `get_state` on six platforms.

### Fifth alignment intake — 2026-10-24

Scient Agent 0.1.2 ships on Oh My Pi 18.12.6.

- Accepted source baseline: OMP `18.12.1`, `291e055836c210f314af3f73f53244e8e9d09de8`, from [PR #27](https://github.com/ScientFactory/scient-agent/pull/27) (tag `omp-sync/v18.12.1`).
- Target: OMP `18.12.6`, `45c35e40c46166dc726ccc52f5d27f40f2449f99`, under `refs/upstream-tags/v18.12.6`. That is 1,557 upstream commits after 18.12.1, changing 907 files. Product version `0.1.2`.
- Inventory: the 15 commits of the 18.12.1 replay, plus the two commits merged to `main` after its import (`28334f2f82`, `0de3efb908`: the failures the v0.1.1 tag run exposed, and the release checks). Both were folded into `SA-RELEASE`.
- Integration: [PR #29](https://github.com/ScientFactory/scient-agent/pull/29). Its sync commit's tree equals the replay's, on `origin/replay/omp-v18.12.6`.

The replay:
- **Generators.** Identity regenerated with no stale rule (563 files), and wording with no stale text (436 files).
- **Contract commits.** Three of the 11 stopped on a conflict:
  - `SA-RELEASE` deletes upstream's CI workflow, which upstream changed. It stays deleted.
  - `SA-PRODUCT` (`dirs.ts`) and `SA-ROOT` (`env.ts`) each import beside a line where upstream added an import (`isBunTestRuntime`). Each hook now follows upstream's import.
- **Hooked files.** Upstream changed 12 of the 41 Oh My Pi files that carry Scient's hooks. Each hook still does what its contract says.
- **Footprint.** Unchanged: 82 marker blocks, 196 lines, in 41 files.

**Two defects, both mine, both fixed.**
- The first replay's generated commits were made with Homebrew's stable `rustfmt`, because the pinned nightly had no `rustfmt` component on the Mac that built it. Stable `rustfmt` ignores `rustfmt.toml`'s alignment options, so 16 Rust files the generators touch came out formatted unlike `main`. The local divergence check accepted them, because it regenerated with the same `rustfmt`. The list of files an import changes beyond upstream's range exposed it. The generators were rerun with the pinned toolchain first on `PATH`, and "Build" now says the generators need it.
- Scient's host-root test failed on Linux CI and passed locally. From 18.12.6, `getLogsDir()` answers a temp folder in any process marked `PI_TEST_RUNTIME`, and Oh My Pi's test runner marks the processes it starts. The test's child stands for the agent, so it no longer inherits the marker. Scient's suites now also pass locally with the marker set.

Reviewing upstream's range for Scient's seams found nothing to adapt. Inherited as is:

| Change | Why Scient inherits it |
|---|---|
| `OMP_AUTH_BROKER_ACCOUNT_POOL_FILE` (18.12.3) | A state selector. The existing `AUTH_BROKER_*` rule names it `SCIENT_AGENT_AUTH_BROKER_ACCOUNT_POOL_FILE`. |
| Approval cache `approval-cache.db`, approval mode `always-ask-cached` | Kept in the agent directory, which `SA-ROOT` places under Scient's root. |
| Test logs in `<tmpdir>/omp-test-logs-<uid>`, and the natives unit-test crash folder | Only test processes write there. The agent's own logs stay under its root. |
| Build variables `OMP_KEYMAP_DARWIN_HELPER`, `OMP_INPUT_RELEASE_HELPER`, `OMP_OAUTH_RELAY_BINARY` | They embed helper executables at build time; nothing reads them at run time. |
| `set_todos` saves a `user_todo_edit` entry; MCP progress on `tool_execution_update`; abort also cancels background built-in commands; `/mcp reauth` over RPC | Additive. The RPC wire schema has no upstream change, and the protocol stays v2. |
| A stopped run stays stopped (18.12.4): a background result no longer restarts it | Agent behavior, inherited like the rest of the agent loop. |
| Background job widgets (`async.widgets`, on by default) | Agent behavior. Over RPC a widget is written when the agent's own job tools read a running job: a model call, counted in the session's usage. Desktop draws no widgets; it can turn the setting off in the agent's config. |

**Known failures.** The 18.12.1 entries lapsed. Oh My Pi's six buckets were then run untouched on 18.12.6, on Scient's runner type and concurrency:
- `coding-agent-native` 8 times;
- `coding-agent-runtime` and `coding-agent-ui` 3 times each;
- the others twice.

Only `coding-agent-native` failed, in two tests:

| Test | Untouched 18.12.6 | Untouched 18.12.1 |
|---|---|---|
| "re-reads an archive rewritten in place …" | 4 of 8 | 5 of 16 |
| "does not rerun a call detached before its code started …" (relay) | 2 of 8 | 5 of 16 |

Both are listed for 18.12.6's commit. The other five 18.12.1 entries did not fail and were dropped.

A second probe then ran `coding-agent-native` 8 more times on untouched 18.12.6 and 8 times on Scient's replay, side by side:

| Test | Untouched, all 16 runs | Scient's replay, 8 runs |
|---|---|---|
| "re-reads an archive rewritten in place …" | 5 | 3 |
| "does not rerun a call detached before its code started …" (relay) | 4 | 6 |
| "hands the scope to a new broker after its runtime dir is deleted under it" | 1 | 0 |
| "imports cookies, round-trips storage, and restores a saved state in a fresh tab" | 1 | 0 |
| "libkitty end-to-end > replaces retired history after /shake …" | 0 | 1 |

The relay test fails the same way on both trees: the reattach race outlasts the call's one-second budget.

The libkitty test also failed in the CI run that the PR's final commit triggered on its branch. The PR run of the same tree passed. It never failed untouched: 16 bucket runs, plus 120 local runs of its file with six running at once. On Scient's tree locally it failed once in 30 such runs, then passed 144 more. Scient changes nothing it renders: its changes to the terminal interface are names. The check that failed follows a render wait with no condition.

It is not listed, because it has not been seen failing untouched. A release run that fails on it is rerun, as v0.1.1's was. The two untouched-only failures are not listed either; neither has failed on Scient's tree.

#### Local checks

On macOS (Apple silicon), against the replay, all passed:
- identity and wording `--check`;
- the checker's and generators' own cases (64);
- `check:ts`: two lint warnings, both in upstream tests;
- the divergence check in replay mode: 15 commits, each of the 3 generated commits matching its generator;
- Scient's own tests in utils (13), natives (8), coding-agent (34) and ai (1), with and without `PI_TEST_RUNTIME`.

The native addon and the executable were built with the pinned nightly and Bun 1.4.2. Not run locally: Rust checks and tests, and Oh My Pi's suites, which CI runs.

#### Compiled qualification

Against a local macOS arm64 build of the replay:
- SHA-256 `db2e5fbd51…`;
- `--runtime-info` reports product `scient-agent`, version `0.1.2`, upstream `oh-my-pi` 18.12.6 `45c35e40c4`, RPC protocols 1 and 2.

The previous binary was the published v0.1.1 for macOS arm64 (SHA-256 `d979b22d14…`, checked against its checksum file).

| Check | Observed result |
|---|---|
| Isolation check | Passed. Hosts contacted on startup: the model catalog and providers' public model lists, as before. |
| `capability-check.ts`, candidate after v0.1.1 | Passed every case: the v0.1.1 session resumed and continued, the snapshot rolled back, the native Skill's text arrived, eval computed 42, the shell artifact was written, two overlapping children completed. |
| The same check, v0.1.1 as both binaries | Passed. |
| Scient Desktop's live suites against the candidate and v0.1.1, both on this machine | Identical on both: 23 passed, 8 failed, 2 skipped. |

The live-suite runs used Desktop `origin/main` `57277d459b` plus [Desktop PR #650](https://github.com/ScientFactory/scient-desktop/pull/650), which requests delta-only message updates. Every Oh My Pi suite ran with `OMP_QUALIFY_TARGET=scient`, and `ScientAgent.live.test.ts` ran beside the stock `omp` installed here (18.3.1). No model turn was run.

The eight failures:
- Two custom-model cases need `gemma4:12b-it-qat`, which this machine's Ollama lacks.
- Coexistence and load fail because the stock `omp` 18.3.1 session does not open.
- Two provider-status checks read `warning`: the test home has no sign-in.
- Stop on a waiting native job times out, and fork continuity's history count fails before its restart. These two are recorded for v0.1.0 under the fourth intake.

No candidate-specific regression was found.

### Sixth alignment intake — 2026-10-26

Scient Agent 0.1.3 is aligned with Oh My Pi 18.13.0 ([PR #32](https://github.com/ScientFactory/scient-agent/pull/32)).

- Frozen owned `main`: `9b075be95c99c25b5ee99f71bd20ce97f1fe3699`.
- Accepted source baseline: OMP `18.12.6`, `45c35e40c46166dc726ccc52f5d27f40f2449f99`, from [PR #29](https://github.com/ScientFactory/scient-agent/pull/29), tag `omp-sync/v18.12.6`.
- Target: OMP `18.13.0`, `011ab732fa2d8657203d17f6af80d57809eb24f4`, under `refs/upstream-tags/v18.13.0`: 603 upstream commits, changing 770 files. Product version `0.1.3`.
- Inventory: the 15 commits of the accepted replay, replacing all three generated commits, and all three commits after `929589c84500` on `main`. The probe record (`40aed12f7b`) is folded into `SA-RELEASE`; the spool cap (`6d0b65d4bf`) and discovery sources (`9b075be95c`) remain their own contract commits. Discovery also retains its `SA-ROOT` dotenv regression coverage.
- Replay: `replay/omp-v18.13.0`, 17 commits: generators, identity, 13 contracts in ledger order, wording and RPC clients. Integration imports that replay's exact tree onto frozen `origin/main` as `sync: Oh My Pi 18.13.0`.

| Step | Result |
|---|---|
| Identity generator | No stale rule; 569 files renamed. Repo-pinned `nightly-2026-10-06` rustfmt first on PATH. |
| Contract commits | Only `SA-RELEASE` conflicted: upstream changed `ci.yml`, `flake.lock` and `flake.nix`; all three retain Scient's registered deletions. All other contracts replayed without conflicts. |
| Wording generator | No stale text; 443 files rewritten. |
| RPC generator | Regenerated the schema and TypeScript, Python, Rust and Go clients. |
| Hooked files upstream changed | 12 of 45; reviewed against every ledger contract. |
| Footprint | Unchanged from frozen `main`: 90 marker blocks, 210 lines, in 45 files. The accepted 18.12.6 replay had 82/196/41; the difference is the already merged spool and discovery contracts. |

No contract hook needed adapting, and no new tests were added. Inherited as is:

| Seam | Incoming change and disposition |
|---|---|
| Identity, root and native cache | No new state selector or home folder requiring a rule. Relay extension installation/self-update uses `getBrowserRelayDir()/extension`, under the existing root. Python scans all PATH candidates after the existing managed Python folder. Native loader/cache and root hooks are unchanged. |
| Services | Marketplace refresh moves until after session setup, still honoring Scient's default `off`. Self-update guard and default-off issue reporting remain. The relay updates its installed extension from bundled assets, not a network updater. |
| Startup/provider network | llama.cpp discovery gains fallback loopback port 9931 after 8080; `LLAMA_CPP_BASE_URL` still selects one endpoint. Cursor account/plan requests, Xiaomi regional validation and Antigravity request headers/scopes remain provider behavior. `PI_ANTHROPIC_API_VERSION` is tuning, not a state selector. No new automatic OMP reporting or release fetch was found. |
| Discovery | The capability registry seam and `SCIENT_AGENT_ENABLE_SOURCES` union are unchanged. Skill slash commands gain `side` metadata; `--no-context-files` can suppress context discovery. Skill-description compression changes model-role selection while keeping its existing cache under the root. |
| Auth and RPC startup | Model registry adds discovery fallbacks/cache namespace changes and account project IDs. Sign-in revalidation, broker ownership, logout and model-less startup hooks remain valid. |
| Spool | `rpc-output.ts` is unchanged upstream. Scient's byte cap and dead-process cleanup replay intact. |
| Product, worker, brand, policy, build and release | Product CLI gains upstream flags/Windows console-title handling around the existing runtime-info hook. Worker, symbol, policy and stable-expression hooks are unchanged. Updated upstream CI/Nix files remain deleted; no upstream publication workflow is activated. |

**RPC changes for Desktop.** Protocol versions stay 1 and 2; no command or frame type is added or removed. The complete wire-definition delta is:
- `prompt_result.error.code?: "cost_cap"`: non-retryable refusal when `session.maxCost`/`--max-cost` is reached. The process stays alive, and later prompts fail until the cap is raised. It can settle without a model run; Desktop must accept the terminal error without waiting for an `agent_start`.
- `SessionStats.editRejections?: Record<string, number>` in `get_session_stats`.
- `BtwHistoryRecord.images?` and `BtwHistoryTurn.images?`: image content arrays in `btw`, `get_btw_history` and `btw_record` snapshots. The new TUI-only topic `title` is explicitly stripped from RPC.

Existing notice events can carry source `cost-gate` (warning/error). Open-ended transcript/tool payloads also gain custom message type `rewind-report` and edit failure `details.errorKind` (the source for edit-rejection counts). Skill prompt rendering/currentness handling changes internally without a command-shape change. `dumpTools` still lists top-level tools only; upstream's new documentation explains that MCP devices can instead be mounted under `xd://`, not new RPC commands. These are inherited runtime capabilities, not a claim of Desktop UI support or live Desktop qualification.

**Known failures.** The 18.12.6 entries lapsed. The PR's first CI run passed every bucket except `coding-agent-native`, which failed only the archive re-read test. A probe then ran `coding-agent-native` 8 times on untouched 18.13.0 and 8 times on Scient's replay, side by side, on Scient's runner type and concurrency. Untouched 18.13.0 failed 7 of its 8 runs; Scient's replay failed 4 of 8. Six tests failed untouched, and all six are listed for 18.13.0's commit:

| Test | Untouched 18.13.0 | Scient's replay |
|---|---|---|
| "re-reads an archive rewritten in place …" | 4 of 8 | 1 of 8 |
| "does not rerun a call detached before its code started …" (relay) | 3 of 8 | 1 of 8 |
| "accepts an untrusted certificate for the tab's lifetime …" | 2 of 8 | 3 of 8 |
| "opens a default tab in the browser of the tab … used last …" | 1 of 8 | 0 of 8 |
| "paints each requested image-only page …" (PDF screenshots) | 1 of 8 | 0 of 8 |
| "puppeteer's own request subscriptions unsubscribe during a run" | 1 of 8 | 0 of 8 |

Two tests failed once each, on Scient's replay only, and are not listed: the libkitty "/shake" end-to-end test (which also failed only on Scient's tree at 18.12.6) and "allows a cancelled bash job to run its TERM cleanup". Neither touches a Scient hook; one failure in eight is within the noise the untouched runs show.

#### Local checks

On macOS arm64 with Bun 1.4.2 and the repo-pinned October nightly:
- Identity and wording `--check`, all 64 script tests and `check:ts` pass (seven lint warnings in three upstream test files).
- Replay-mode divergence verification passes: 17 commits, all three generated commits equal their generators, footprint 90/210/45.
- Scient suites pass both with and without `PI_TEST_RUNTIME`: utils 15, natives 8, coding-agent 48, ai 1. Controllers use disposable homes.
- Affected upstream RPC/cost/stats suites pass: 82 cases across six files (`rpc-prompt-result`, `rpc-btw`, `rpc-skill-command`, `rpc-mcp-discovery`, `cost-gate`, `agent-session-stats`).
- Native addon and compiled macOS arm64 executable build; `--runtime-info` reports Scient Agent 0.1.3, OMP 18.13.0 at the full pin above, RPC `[1,2]`, build ID `source`. Compiled isolation passes.

Not run locally: Rust tests and hosted-model turns. CI builds and checks the six platforms and runs the six buckets.

### Seventh alignment intake — 2026-11-02

Scient Agent 0.1.4 is aligned with Oh My Pi 18.15.0.

- Frozen owned `main`: `9825e522bc2f6b48dd3159b0a72b77e72b1e82e7`.
- Accepted source baseline: OMP `18.13.0`, `011ab732fa2d8657203d17f6af80d57809eb24f4`, tag `omp-sync/v18.13.0`.
- Target: OMP `18.15.0`, `3fedf8d53267e32a6d7521ce725fdcc4a36fdc67`, under `refs/upstream-tags/v18.15.0`: 1,809 commits (1,314 without merges), changing 2,073 files. Product version `0.1.4`.
- Inventory: the 17 commits of the accepted replay, replacing all three generated commits. `main` has no commit after the `sync:` import.
- Replay: `replay/omp-v18.15.0`: generators, identity, 15 contracts in ledger order, wording and RPC clients.

| Step | Result |
|---|---|
| Identity generator | No stale rule; 590 files renamed. |
| Contract commits | Only `SA-RELEASE` conflicted: upstream changed `ci.yml`, `nix.yml`, `flake.lock`, `flake.nix` and `nix/package.nix`, which keep their deletions. Upstream's two new Nix files are added to that deletion. |
| Wording generator | No stale text; 454 files rewritten. It now also refreshes the export viewer's pin. |
| RPC generator | Regenerated the schema and TypeScript, Python, Rust and Go clients. |
| Hooked files upstream changed | 26 of 47; reviewed against every ledger contract. A separate review of the replay by Codex found no correctness problem. |
| Footprint | 98 marker blocks, 224 lines, in 49 files, from 90, 210 and 45. The growth is `SA-EXPORT`, `SA-HOST-PAGES` and the favicon hook. |

Changes beyond the replay:

| Change | Why |
|---|---|
| Bun 1.4.4 in `scient.yml` | Upstream's engine floor moved past the 1.4.2 the workflow pinned. |
| `OMP_TEST_TIMEOUT: "120"` in `upstream-tests` | Upstream's CI sets it and Scient's job did not, so tests ran under the 30-second default. `coding-agent-native` on untouched upstream went from failing 7 of 8 runs at 18.13.0 to 1 of 8 here. |
| New contract `SA-EXPORT` | Upstream's packaged HTML export loads its viewer from a CDN by checksum. Scient's rewritten wording changes the viewer's bytes, so `bun install` refused the stale pin and the file does not exist on that CDN. The binary embeds its viewer. |
| New contract `SA-HOST-PAGES` | `/stats` opened the system browser beside Scient Desktop. |
| `SA-BRAND` covers the dashboard's favicon | The dashboard's tab still carried Oh My Pi's mark. |
| Two wording rules | The generator had rewritten a URL scheme in `hyperlink.test.ts`, and had missed an escaped word in `cursor-system-prompt-history.test.ts`. Both failed every run on Scient's tree only; the probe caught them. |

**RPC changes for Desktop.** Protocol versions stay 1 and 2. New commands: `navigate_tree`, `abort_branch_summary`, `set_label`, `get_session_lease`, `dictation_start`, `dictation_stop`, `live_connect`. New frames: `manual_compaction_start`, `manual_compaction_end`, `dictation_state`, `dictation_transcript`, `dictation_end`. `message_update` deltas now carry the block or message a client needs to rebuild the stream. `extension_ui_request` `input` can carry `secret: true`. Desktop's matching change is a separate pull request; older hosts ignore all of this.

**Behavior that reaches users.** OpenAI live steering is off by default, so a steer on a GPT model waits for the next tool boundary. A `provider/model` name must match exactly. A subagent model the configuration does not allow is refused.

**Known failures.** The 18.13.0 entries lapsed. A probe (branch `probe/pristine-18150`) ran each bucket on untouched 18.15.0 and on Scient's replay side by side, on Scient's runner type, concurrency and per-test ceiling: `coding-agent-native` 8 times each, the other five twice each.

| Test | Untouched 18.15.0 | Scient's replay |
|---|---|---|
| "removes the workspace folders a session added …" (LSP mux) | 1 of 8 | 0 of 8 |
| "opens a default tab in the browser of the tab … used last …" | 0 of 8 | 1 of 8 |
| "raw predicate wait survives cross-origin document navigation …" | 0 of 8 | 1 of 8 |
| "hands the scope to a new broker after its runtime dir is deleted …" | 0 of 8 | 1 of 8 |
| "routes GET-listener progress during a pending POST …" | 0 of 8 | 1 of 8 |

Only the first is listed: the rule is that an entry fails on untouched upstream. The other four are single failures in tests no Scient hook touches, and a recurrence takes a rerun or a second probe. The relay test also failed untouched at 18.13.0.

#### Local checks

On macOS arm64 with Bun 1.4.4 and the repo-pinned October nightly:
- Identity and wording `--check`, script tests and `check:ts` pass.
- Replay-mode divergence verification passes: 19 commits, all three generated commits equal their generators.
- Scient suites pass: utils 946, natives 185, coding-agent 50, ai 1, scripts 64. Affected upstream RPC, session and model suites pass 296, with 14 skipped.
- Native addon and compiled macOS arm64 executable build; `--runtime-info` reports Scient Agent 0.1.4, OMP 18.15.0 at the full pin above, RPC `[1,2]`. Compiled isolation passes, and the hosts contacted on startup are the same as before.
- `capability-check.ts` against the v0.1.3 binary passes every case.
- A real `--export` from the compiled binary renders in headless Chrome, named Scient Agent.
- Scient Desktop's live suites against the candidate and v0.1.3: identical, 52 passed, 5 failed, 9 skipped. The five are recorded under earlier intakes or need a model this machine lacks.
- Real turns ran through Scient Desktop's candidate on GPT-6 Luna: questions, steering, Stop, Fast, Compact, subagents, background wake-up, images, edits, Python and resume after a restart.

Not run locally: Rust tests. CI builds and checks the six platforms and runs the six buckets.

### Eighth alignment intake — 2026-11-07

Scient Agent 0.1.4 is aligned with Oh My Pi 18.18.0. The 0.1.4 of the seventh intake (Oh My Pi 18.15.0) was never released, so the version stays the next one users receive.

- Frozen owned `main`: `dcd4a55a88eb0831a1a2fdf52ff56799a858af95`.
- Accepted source baseline: OMP `18.15.0`, `3fedf8d53267e32a6d7521ce725fdcc4a36fdc67`, tag `omp-sync/v18.15.0`.
- Target: OMP `18.18.0`, `b5a6b2f7e5b6606b6562e678ead83f21738f34a0`, under `refs/upstream-tags/v18.18.0`: 1,049 commits (817 without merges), changing 2,938 files. Product version `0.1.4`.
- Inventory: the 19 commits of the accepted replay, replacing all three generated commits. `main` has no commit after the `sync:` import.
- Replay: `replay/omp-v18.18.0`: generators, identity, 16 contracts in ledger order, wording and RPC clients.

| Step | Result |
|---|---|
| Identity generator | No stale rule; 598 files renamed. Two new rules rename the launcher a new updater test writes onto `PATH`. |
| Contract commits | `SA-RELEASE` conflicted as before on CI and Nix files that keep their deletions; upstream added none. `SA-PRODUCT` met upstream's new SQLite lock shim in `cli.ts`: `--runtime-info` returns before it, as `--help` and `--version` do. `SA-SERVICES` met the new auto-update in `main.ts`. |
| Wording generator | No stale text; 467 files rewritten. |
| RPC generator | Regenerated the schema and TypeScript, Python, Rust and Go clients. |
| Hooked files upstream changed | 29 of 56; reviewed against every ledger contract. A Codex review of the replay found one defect, fixed below. |
| Footprint | 109 marker blocks, 237 lines, in 56 files, from 98, 224 and 49. |

Changes beyond the replay:

| Change | Why |
|---|---|
| `SA-SERVICES` covers the background auto-update | 18.17 added `update.auto`, offered by the setup wizard. It installs Oh My Pi releases. `canSelfUpdate()` now answers no, so the wizard never offers it and no launch starts its worker, and the worker's hidden entry point refuses to run (Codex found that it bypassed both guards). |
| `SA-AUTH` covers worker-thread subagents | 18.17 runs subagents in worker threads that reach the main thread's credential store through a bridge. `credentials.heldByBroker` crosses it like upstream's own properties. |
| New contract `SA-SHELL-TRACE` | 18.17 records each bash command's execution trace for the terminal's shell view: up to 8 MiB, polled every 80 ms, and every live frame carries the whole trace. Scient Desktop draws none of it. A ten-second loop saved a 3.5 MB trace for 625 bytes of output and kept Desktop's server above 100% CPU for the whole command; with the trace off, the session took 8 KB and the server stayed under 12%. `display.shellVisualization` defaults to off; a user can turn it on. |
| Sign-in classification test | 18.17 added three custom sign-ins (`devin-cli`, `devin-windsurf`, `mistral-vibe-sign-in`). None asks for a pasted key, so they are account sign-ins, as the classification already reported. |

**Reviewed and left as upstream.** Spotlight (`spotlight.experiment`) sends tool results to Stencil's service but is off by default and needs a Stencil credential, like `share` and `collab`. The tiny model and local speech now install their runtimes on first use, under the agent's root. Text verbosity now defaults to low, which shortens answers. No new variable chooses where state lives.

**RPC changes for Desktop.** Protocol versions stay 1 and 2. `bash` results report truncation (`elidedBytes`, `elidedLines`, `columnTruncated*`, `columnMax`) and, when asked, a `trace`. Nothing Desktop reads changed shape.

**Known failures.** The 18.15.0 entry lapsed. A probe (branch `probe/pristine-18180`) ran each bucket on untouched 18.18.0 and on Scient's replay side by side, on Scient's runner type, concurrency and per-test ceiling: `coding-agent-native` 8 times each, the other five twice each. Only `coding-agent-native` failed: 6 of 8 runs untouched, 4 of 8 on the replay. Every other bucket passed every run on both.

| Test | Untouched 18.18.0 | Scient's replay |
|---|---|---|
| 14 tests: browser relay, crashed-tab reattach, frozen tabs, PDF screenshots, input cut mid-gesture, Responses WebSocket recovery | 1 or 2 of 8 each | 0 or 1 of 8 each |
| "allows a cancelled bash job to run its TERM cleanup" | 0 of 8 | 1 of 8 |

The fourteen are listed in `upstream-tests.ts` with their counts. The last is a single failure in a test no Scient hook touches and is not listed; a recurrence takes a rerun or a second probe.

A second probe followed when the pull request's `workspace` job failed twice on "aborts a pipe holder after an earlier graceful stop finishes" (`packages/utils/test/ptree-signal.test.ts`, added upstream the day before 18.18.0). It ran `workspace` six times on each tree: the test failed once on untouched 18.18.0 and once on the replay, and is listed. The cause is in the test's fixture: the root shell reports readiness right after forking, before its descendant has run `trap "" TERM`, so the graceful stop's SIGTERM can end the descendant first and leave the later abort nothing to act on. Delaying that `trap` makes it fail every run. The fix belongs upstream; Scient's tree keeps the test as written.

#### Local checks

On macOS arm64 with Bun 1.4.4 and the repo-pinned October nightly:
- Identity and wording `--check`, script tests and `check:ts` pass.
- Replay-mode divergence verification passes: 20 commits, all three generated commits equal their generators.
- Scient suites pass: utils 951, natives 194, coding-agent 52, ai 1, scripts 64. Affected upstream RPC, session, model, auth, updater and setup-wizard suites pass 1,005, with 15 skipped; the bash, shell, trace and settings suites pass 614.
- Native addon and compiled macOS arm64 executable build; `--runtime-info` reports Scient Agent 0.1.4, OMP 18.18.0 at the full pin above, RPC `[1,2]`. Compiled isolation passes, and the hosts contacted on startup are the same as v0.1.3's.
- `capability-check.ts` against the v0.1.3 binary passes every case.
- A real `--export` from the compiled binary renders in headless Chrome, named Scient Agent, with its viewer embedded.
- Scient Desktop's live suites against the candidate and v0.1.3: identical, 66 passed, 5 failed, 9 skipped. The five fail on both and need a model this machine lacks or are recorded under earlier intakes.
- Real turns through a Scient Desktop dev app on `main` (`8d32bf8e12`) with GPT-6 Luna: bash with Hebrew, Chinese and accented text, a question through `ask`, a subagent running Python, Stop and continue, Compact, `/stats` opening in Scient's browser, and resume after a restart. One compaction, right after a stopped command, lost two earlier answers; a later fact survived compaction and restart. This compaction path is unchanged since before 18.15.0.

Not run locally: Rust tests. CI builds and checks the six platforms and runs the six buckets.

### Ninth alignment intake — 2026-11-10

Scient Agent 0.1.5 is aligned with Oh My Pi 18.18.6.

- Frozen owned `main`: `b131cb176ce747c1c008caaa41f4da10357f2a51`.
- Accepted source baseline: OMP `18.18.0`, `b5a6b2f7e5b6606b6562e678ead83f21738f34a0`, tag `omp-sync/v18.18.0`.
- Target: OMP `18.18.6`, `9058ab9d229663e229e2867824ba6df6f21e9e59`, under `refs/upstream-tags/v18.18.6`: 1,002 commits (737 without merges), changing 1,028 files. Product version `0.1.5`.
- Inventory: the 20 commits of the accepted replay, replacing all three generated commits, and the five commits on `main` after the `sync:` import, each folded into its contract: the release copy to `downloads.scientfactory.com`, OAuth email metadata for hosts and its regenerated clients, the zstd copy of each release binary, and the Intel Mac Rust cache.
- Replay: `replay/omp-v18.18.6`: generators, identity, 17 contracts in ledger order, wording and RPC clients.

| Step | Result |
|---|---|
| Identity generator | No stale rule and no new one; 609 files renamed. |
| Contract commits | `SA-RELEASE` conflicted as before on the CI and Nix files it deletes. `SA-ROOT` met upstream's new OpenTelemetry handling of `.env` values in `env.ts`. `SA-AUTH` met 18.18.2's sign-out, which now goes through the agent session; one Scient test changed with it. |
| Wording generator | No stale text; 474 files rewritten, with four new rules for the prompts (below). |
| RPC generator | Regenerated the schema and TypeScript, Python, Rust and Go clients, now with the form messages below. |
| Hooked files upstream changed | 20 of 56; reviewed against every ledger contract. |
| Footprint | 126 marker blocks, 300 lines, in 58 files, from 109, 237 and 56. |

Changes beyond the replay:

| Change | Why |
|---|---|
| New contract `SA-ASK-FORM` | 18.18.3 made `ask` send one HTML form. RPC has no form surface, so every RPC host, Scient Desktop included, would have been asked one field at a time instead of on the one question card it shows today. Desktops update the agent on their own, so the fallback ships with the agent: a host that sends `set_form_dialog` receives the whole form (`form` request, answered with the form's data); a host that only sends `set_ask_dialog` gets the form on its one card, with choices as options, text fields as free-text questions, the rest of the form in the question text, and a failing answer asked again. Hidden inputs are submitted as the form has them. Upstream's test that an opted-in host is still asked field by field changes with it, in marked blocks. |
| Prompts for researchers | Upstream's role, "trusted coding assistant", and three personality lines assumed a programmer. The role is now "Scient's trusted research and coding assistant", and each personality matches its explanations to the reader's expertise instead of assuming a technical reader. `rename-wording.ts` owns the four sentences and stops when upstream moves one. Everything else in 18.18.2's rewritten prompt comes in as written. |
| Toolchain | Upstream's Rust nightly moved from 2026-10-06 to 2026-11-08. The generated commits were made with that toolchain's `rustfmt` first on `PATH`. |

**RPC changes for Desktop.** Protocol versions stay 1 and 2. New: the `set_form_dialog` command, the `form` UI request and its response, all used only by a host that opts in. A host that does not opt in sees `ask` exactly as before.

**Known failures.** The 18.18.0 entries lapsed. A probe (branch `probe/pristine-18186`, run 42796894484) ran each bucket on untouched 18.18.6 and on Scient's replay, on Scient's runner type, concurrency and per-test ceiling: `coding-agent-native` 8 times each, the other five twice each. The probe's jobs report success whatever their tests do, so their logs were read test by test. Every bucket but `coding-agent-native` passed every run on both trees.

| Test | Untouched 18.18.6 | Scient's replay |
|---|---|---|
| "captures a targeted background tab without switching the user's visible tab" | 8 of 8 | 8 of 8 |
| 10 tests: crashed-tab reattach, closing an owned page, cancelled page listeners, Responses WebSocket recovery | 1 or 2 of 8 each | 0 of 8 each |
| "opens a default tab in the browser of the tab … used last" | 1 of 8 | 2 of 8 |
| The `ask` RPC test above, before it changed with `SA-ASK-FORM` | 0 of 8 | 8 of 8 |
| 2 tests: a click cut off mid-gesture, incomplete tool arguments over WebSocket | 0 of 8 | 1 of 8 each |

The twelve that failed untouched are listed in `upstream-tests.ts` with their counts. The `ask` test failed on every replay run because the contract changes what it checks; it now checks the contract. The last two failed once each in code no Scient hook touches and are not listed; a recurrence takes a rerun or a second probe. The first CI run of this alignment read the probe's jobs as passing and listed nothing; its `coding-agent-native` job failed on the `ask` test, the background-tab screenshot, and two tests the probe never saw fail ("closes a frozen tab directly", and a Responses WebSocket first-event timeout listed for 18.18.0).

#### Local checks

On macOS arm64 with Bun 1.4.4 and the repo-pinned November nightly:
- Identity and wording `--check`, the script tests (73) and `check:ts` pass; the ask fallback's tests pass (11).
- Replay-mode divergence verification passes: 21 commits, all three generated commits equal their generators.
- Compiled macOS arm64 executable: `--runtime-info` reports Scient Agent 0.1.5, OMP 18.18.6 at the full pin above, RPC `[1,2]`. Compiled isolation passes, the hosts contacted on startup are the same as v0.1.4's, and `capability-check.ts` passes every case.
- Scient Desktop's live suites against the candidate and v0.1.4: the same tests fail on both. They need a model in a fresh root, which this machine lacks (its Ollama has none), or fail on v0.1.4 the same way.
- Real turns through a Scient Desktop dev app on `main` with GPT-6 Luna: the role wording, bash with Hebrew, Chinese and accented text, a two-question `ask` form on one Desktop card with both answers received, a subagent running a paired t-test in Python (numbers checked independently), Stop and continue, Compact with earlier facts kept, `/stats` in Scient's browser, and resume after a restart. With GPT-6.1 Terra on `main` after Scient Desktop #822, a read-only computer-control call. The test found one defect, a text field's example shown as "For example: e.g. 0.05"; it was fixed and checked again in the app.

Not run locally: Rust tests. CI builds and checks the six platforms and runs the six buckets.

### Tenth alignment intake — 2026-11-16

Scient Agent is aligned with Oh My Pi 18.20.3.

- Frozen owned `main`: `c5d005c9ab75e205a5f76bb00639f0e59974bc41`.
- Accepted source baseline: OMP `18.18.6`, `9058ab9d229663e229e2867824ba6df6f21e9e59`, tag `omp-sync/v18.18.6`.
- Target: OMP `18.20.3`, `90935366da0c368a437da4343ae748b03a2ffe97`, under `refs/upstream-tags/v18.20.3`: 1,875 commits across eight releases (18.18.7 to 18.20.3), changing 1,661 files.
- Inventory: the 21 commits of the accepted replay, replacing all three generated commits, and the 39 commits on `main` after the `sync:` import:
  - Ten new contracts, each one commit: `SA-NEXT-MESSAGE` (2 commits folded), `SA-MAC-GRANT`, `SA-AX-QUIET`, `SA-USAGE-RESET`, `SA-FAILURE-KIND`, `SA-LIVE-HOST-DELEGATION` (4), `SA-CHATGPT-APPS` (2), `SA-DICTATION`, `SA-PROMPT-CACHE` and `SA-PLAN-MODE` (4).
  - Folded into `SA-RELEASE`: the Xcode 27 Apple silicon build, the release in Desktop's order (three commits) and the version as the release run's input. Folded into `SA-PRODUCT`: `hostCommands` in `--runtime-info`.
  - `SA-WEBMCP-FEATURE` retired as upstreamed (below).
  - Superseded: the six `release: Scient Agent 0.1.x` version bumps (a release run now stamps the version), and eight generated RPC commits, regenerated once.
- Replay: `replay/omp-v18.20.3`: generators, identity, 28 contracts in ledger order (27 active, one upstreamed), wording and RPC clients.

| Step | Result |
|---|---|
| Identity generator | Two rules removed: upstream deleted `scripts/ci-release-build-binaries.test.ts` and `scripts/musl-release.test.ts`. New rules: 18.20.x pools X11 input pairs machine-wide (at most two, a free one adoptable by any session), named `OMP MPX v2.` and held through the `_OMP_MPX_HOLDER` property, so Scient Agent and a stock omp would have shared and freed each other's pairs. They are now `SCIENT MPX v2.` and `_SCIENT_MPX_HOLDER`, and the input listener's device prefix follows. The prefix is short because the name also names the uinput devices, which upstream's test keeps under 80 bytes (77 at most). Two upstream tests got the renames their code already had: `app=omp` in `extension-ui-controller.test.ts`, and the build file name and its error in `build-service.test.ts` (see Known failures). 620 files renamed. |
| Contract commits | `SA-RELEASE` conflicted as before on the CI and Nix files it deletes; the workspace job no longer runs `scripts/release.test.ts`, which upstream deleted. `SA-ROOT`'s hook in `config.ts` is gone: upstream now takes the agent's own user-config base from `getAgentDir()`, which follows a host root through `SA-ROOT`'s hooks in `dirs.ts`, so the hook and its registration were dropped and `user-config-root.test.ts` still passes. `SA-AX-QUIET` met upstream's split of `point_owner` into a hit-test and a window read; the trust guard stays at the top of `point_owner`. `SA-LIVE-HOST-DELEGATION` met upstream's offline-provider check in the live controller: the check runs before the host-turn gate, which would otherwise swallow a model change while a delegated request waits, and a new test holds that. `SA-PLAN-MODE` met upstream's removal of the `blocked` todo status. |
| Wording generator | One text moved: upstream dropped the backticks in `cfg.md`, and the rule follows. 489 files rewritten. |
| RPC generator | Regenerated the schema and TypeScript, Python, Rust and Go clients. |
| Hooked files upstream changed | 29 of 70; reviewed against every ledger contract. |
| Footprint | 193 marker blocks, 506 lines, in 70 files, from 126, 300 and 58 at the ninth intake: the ten contracts added since. |

Decisions:

| Change | Why |
|---|---|
| `SA-WEBMCP-FEATURE` upstreamed | 18.20.3 launches Chromium with `--enable-features=WebMCP,WebMCPTesting,DevToolsWebMCPSupport` itself, the flag the hook added for Chrome 157. |
| WebKit engine left at `~/.o2/lib/abkit` | 18.19.0 opens browser tabs in Oh My Pi's WebKit engine, ABKit, which it downloads from `build.stencil.so` (SHA-256 checked) into `~/.o2/lib/abkit`. That folder holds the engine's binaries only, no agent state, and is shared with Tern by design; moving it would stop Tern and Scient Agent from finding each other's engine. `browser.webkitPath` and `PI_BROWSER_WEBKIT_PATH` still choose another one. |
| Antigravity CLI | 18.20.2's managed `agy` binary and its state live under the config root (`getAntigravityCliDir()`), so they follow a host root with no change. Its sign-in is listed as an account sign-in. |
| Secrets | 18.20.0's changelog describes a rewrite of secret redaction (Rust regex rules, word placeholders) that upstream reverted the same day (`53dd4c6a31`), before the release. What shipped is faster redaction and two fixes; `secrets.yml` and its placeholders are unchanged. |

**RPC changes for Desktop.** Protocol versions stay 1 and 2. Upstream removed the `blocked` todo status and its `blocker` note, and select requests carry optional `initialIndex`, `selectionMarker`, `checkedIndices` and `markableCount`. Scient Desktop's decoders accept both: it still knows `blocked` and ignores fields it does not read. Showing an `ask` checkbox's checked state is a possible Desktop addition, not a requirement.

**Known failures.** The 18.18.6 entries lapsed. A probe (branch `probe/pristine-18203`, run 43829607832) ran each bucket on untouched 18.20.3 and on Scient's replay, on Scient's runner type, concurrency and per-test ceiling: `coding-agent-native` 8 times each, the other five twice each. Its jobs report success whatever their tests do, so their logs were read test by test with `upstream-tests.ts`'s own judge.

| Test | Untouched 18.20.3 | Scient's replay |
|---|---|---|
| 4 `extension-ui-controller` OSC 7501 run-status tests | 0 of 2 | 2 of 2 |
| 6 `build-service` tests (the `coding-agent-singleton` bucket) | 0 of 2 | 2 of 2 |
| 5 renderer-crash tests and the owned-page close test in `browser-tab-worker-startup` | 1 of 8 each | 1 of 8 each |
| `never executes incomplete tool arguments…` (Responses WebSocket recovery) | 1 of 8 | 1 of 8 |
| 4 tests: a git-watcher branch switch, a Tern off-viewport action, a Chromium PDF screenshot, a JSON lexer timing test (`workspace`, of 2) | 1 each | 0 each |
| 4 tests: two Responses WebSocket recovery cases, the relay's default tab, a Tern not-editable action | 0 each | 1 of 8 each |

The first two rows were Scient defects, not flakes: both tests expect upstream's name where the code reports Scient Agent's (`app=omp` in the OSC 7501 record, `omp-darwin-arm64` as the build file). The identity generator now renames those expectations with the code, and both buckets pass locally on the final replay. The eleven tests seen failing untouched are listed in `upstream-tests.ts` with their counts. The last row's four failed once each in browser and WebSocket code no Scient hook touches and are not listed; a recurrence takes a rerun or a second probe.

#### Local checks

On macOS arm64 with Bun 1.4.4 and the repo-pinned November nightly:
- Identity and wording `--check`, the script tests (79) and `check:ts` pass. Scient's own tests pass: `coding-agent` 101, `natives` 205, `utils` 15, `ai` 1.
- Oh My Pi's `coding-agent-ui`, `coding-agent-singleton`, `coding-agent-runtime` and `workspace` buckets pass, run as CI runs them. A shell inside Scient Desktop carries its `SCIENT_AGENT_*` variables (the host root, the config overlay that keeps goals running over RPC, extra discovery sources), and a few tests rightly follow them; run the tests with those variables cleared.
- Replay-mode divergence verification passes: 32 commits, all three generated commits equal their generators.
- Compiled macOS arm64 executable: `--runtime-info` reports Scient Agent 0.1.11, OMP 18.20.3 at the full pin above, RPC `[1,2]`, `hostCommands` `apps` and `dictate`. Compiled isolation passes, and the hosts contacted on startup are the same seven v0.1.11 contacts. `capability-check.ts` against v0.1.11 passes every case.

Not run locally: Rust tests and the `native` and `coding-agent-native` buckets. CI builds and checks the six platforms and runs the six buckets.

Review: a Claude review of the replay found the two defects fixed above (the shared X11 input pairs and the swallowed model change), and a second pass verified both fixes.

### Eleventh alignment intake — 2026-11-17

Scient Agent is aligned with Oh My Pi 18.22.0.

- Frozen owned `main`: `53f46ae44295221dabc4db4f1e8fe2a6e62d0717`.
- Accepted source baseline: OMP `18.20.3`, `90935366da0c368a437da4343ae748b03a2ffe97`, tag `omp-sync/v18.20.3`.
- Target: OMP `18.22.0`, `3e8cff3b7ce19a805c11a26a6dd1703066435851`, under `refs/upstream-tags/v18.22.0`: 118 commits across two releases (18.21.0 and 18.22.0), changing 455 files.
- Inventory: the 32 commits of the accepted replay, replacing all three generated commits, and the 18 commits on `main` after the `sync:` import:
  - Six new contracts, each one commit: `SA-SECURITY`, `SA-ACCESS-POLICY`, `SA-CCA-STRING-ENUMS`, `SA-BROWSER-DEADLINE` (2 commits folded), `SA-RELAY-CONNECT` and `SA-CONTEXT`.
  - Folded into `SA-USAGE-RESET`: a usage limit without a status reports 429. Into `SA-FAILURE-KIND`: the `network` kind. Into `SA-CHATGPT-APPS`: an app's catalog description and an existing connector's tool names, the `SA-CHATGPT-APPS` part of the commit that added `SA-CONTEXT`. Into `SA-PROMPT-CACHE`: `cache_warming_stopped` and its `stoppedAt` (2 commits). Into `SA-RELEASE`: the reused native addon (3 commits), the macOS spelling readiness probe, and the required `CI passed` check with Dependabot for Scient's actions.
  - Superseded: two generated RPC commits, regenerated once.
  - Folding was checked first on the 18.20.3 base: that replay's tree equals frozen `main` but for the generated RPC clients.
- Replay: `replay/omp-v18.22.0`: generators, identity, 34 contracts in ledger order (33 active, one upstreamed), wording and RPC clients.

| Step | Result |
|---|---|
| Identity generator | Two rules changed, both for 18.22.0's backend-neutral disassembler (`disasm/`, which replaced `ida/`). Its host configuration `OMP_DISASM_HOST_CONFIG`, the successor of `OMP_IDA_HOST_CONFIG`, is now `SCIENT_AGENT_DISASM_HOST_CONFIG`. The log-file rule had also matched the daemon prefix `omp.${backend}.`, while the open-database limit counts hosts by the literal `omp.ida.` and `omp.ghidra.`: Scient Agent's hosts would never have counted, so `disassembler.maxOpen` would never have closed one. The rule now leaves that prefix, which names hosts in the agent's own broker, as it left `omp.ida.` before. 624 files renamed. New state follows the config root with no rule: Ghidra, its JDK and PyGhidra (`getGhidraDir`, a `rootSubdir`) and the Phonon speech models (under the tiny-models cache); the new `.omp-ready` and `.omp-mlx-lm` markers are renamed by existing rules. |
| Contract commits | Two conflicts. `SA-CHATGPT-APPS`: upstream now registers discovered MCP tools through their own extension and loads file custom tools per working directory; the apps extension is pushed beside upstream's inline factories, before the MCP one, as before. `SA-PLAN-MODE`: upstream reworded the comment beside the hook that leaves plan mode on `new` and `switch`. |
| Wording generator | One rule removed: upstream replaced `prompts/tools/ida.md` with the backend-neutral `dsm.md`, which the generic rules cover. 490 files rewritten. |
| RPC generator | Regenerated the schema and TypeScript, Python, Rust and Go clients. |
| Hooked files upstream changed | 22 of 86; reviewed against every ledger contract. |
| Footprint | 234 marker blocks, 643 lines, in 86 files, from 193, 506 and 70 at the tenth intake: the six contracts added since and the folded changes, and one line of `SA-SHELL-TRACE` in an upstream test 18.21.0 added (see Known failures). |

Decisions:

| Change | Why |
|---|---|
| `SA-BROWSER-DEADLINE` kept | 18.22.0 ends the retry loop before a round its remaining time cannot cover (`elapsed + delay >= timeoutMs`), which fixes the failure that made Scient add the contract. On 18.22.0's code five of the contract's eight cases still fail: a reply that arrives at the deadline can still authorize input, and a pending read can outlive the action. |
| Run lifecycle | 18.21.0 splits a run's loop ends into `agent_pause` and one final `agent_end` inside the agent. The RPC wire keeps its contract (`loop-end-wire.ts`): every stopped loop is an `agent_end` with `isTerminal` and `yielded`, plus `awaitingAsyncWork` when only outside work can resume the run. `prompt_result` still follows the yield. Scient's prompt-cache and prompt-result hooks read neither event. |
| Capability check | 18.21.0 probes an unknown model's reasoning support with requests of its own. The check's stub model now declares `reasoning: false`, so the probes do not count as subagent starts. |

**RPC changes for Desktop.** Protocol versions stay 1 and 2. Additions only: `agent_end.awaitingAsyncWork`, a broader `hasPendingAsyncWork` (child agents and queued peer messages also wake a session) and a shell `fork` outcome. Scient Desktop reads `yielded` before `isTerminal` and ignores fields it does not read. One change in behavior needs a Desktop change: a run paused on outside work (`isTerminal: false`) that ends without being woken, when a job is cancelled or a child agent finishes without writing, now sends a final `agent_end` with no `agent_start` before it. Desktop counted that frame toward whatever turn was open, so if it arrived after a new turn began and before that turn's own run started, the new turn showed the previous reply and could settle early. Desktop now holds the paused run's id and treats its final `agent_end` as the previous turn's ([Scient Desktop #984](https://github.com/ScientFactory/scient-desktop/pull/984)).

**Known failures.** A probe (branch `probe/pristine-18220`, run 43990378571) ran each bucket on untouched 18.22.0 and on Scient's replay, on Scient's runner type, concurrency and per-test ceiling: `coding-agent-native` 8 times each, the other five twice each. Its logs were read test by test with `upstream-tests.ts`'s own judge. The 18.20.3 entries lapsed.

| Test | Untouched 18.22.0 | Scient's replay |
|---|---|---|
| `bash-session-state` keeps an overlapping call's background jobs alive | 0 of 8 | 8 of 8 |
| Utils `scient/product` reports its own release (`workspace`, of 2) | 0 | 2 |
| 4 tests: a timed-out tool activation, background app-CDP input, a cancelled run's page listeners, a Chromium PDF screenshot | 1 of 8 each | 1 of 8 for the first, 0 for the others |
| `browser-relay-tab-isolation` default tab in the browser used last | 0 of 8 | 3 of 8 |
| 2 Responses WebSocket recovery cases, plus an error between tests from the same file in 2 runs | 0 of 8 | 1 to 2 of 8 |
| 8 more: the 6 `browser-tab-worker-startup` renderer-crash and owned-page tests (one run), a cancelled job's TERM cleanup, a stalled extension's queue | 0 of 8 | 1 of 8 each |

The first row was a Scient defect: since 18.21.0 an overlapping call runs in a fork of the busy shell, and with no trace (`SA-SHELL-TRACE`) a run whose background job keeps the output pipe open drains it for 250 ms after exit (`POST_EXIT_IDLE` in `pi-shell`), past the test's 100 ms auto-background threshold; untouched 18.22.0 shows the same 275 ms with the trace off. The test now turns the trace on, as the contract's two other upstream tests do. The second row ran before the replay pinned 18.22.0 in `scient.json`; the test passes on the final replay. The four tests seen failing untouched are listed in `upstream-tests.ts`. The rest failed only on the replay, in browser, WebSocket and shell code no Scient hook touches, and pass locally on the replay (the relay and WebSocket files three times each); they are not listed, and a recurrence takes a rerun or a second probe. The relay default tab also failed once on the tenth intake's replay. Its cause is the extension's extra sockets on a browser's first start, an inherited bug that failed only on the replay in these probes; `SA-RELAY-CONNECT`, merged on `main` during this intake, fixes it.

#### Local checks

On macOS arm64 with Bun 1.4.4 and the repo-pinned November nightly:
- Identity and wording `--check`, the script tests (79) and `check:ts` pass. Scient's own tests pass: `coding-agent` 117, `ai` 4; the `natives` (205) and `utils` (981) suites pass whole.
- 225 Oh My Pi test files around the hooks upstream changed (RPC, agent sessions, cache warming, Tern, live voice, the SDK): 2,526 pass, one fails under load and passes alone (`sdk-autolearn-capture-provider-context`, no Scient hook).
- Replay-mode divergence verification passes: 36 commits, all three generated commits equal their generators.
- Compiled macOS arm64 executable: `--runtime-info` reports Scient Agent 0.1.11, OMP 18.22.0 at the full pin above, RPC `[1,2]`, `hostCommands` `apps` and `dictate`. Compiled isolation passes, and the hosts contacted on startup are v0.1.12's seven. `capability-check.ts` against v0.1.12 passes every case.

Not run locally: Rust tests and Oh My Pi's six buckets in full. CI builds and checks the six platforms and runs the six buckets.

Review: a Codex review of the replay found the two disassembler defects fixed above (the shared host-configuration variable and the uncounted database hosts). It also flagged the Ghidra runner staged under the shared `omp-ghidra-worker` temporary folder; that is how Oh My Pi stages every runner (Python, MLX, and IDA before it), by content hash in an owner-private folder, so identical bytes share a file and it was left as it was at earlier alignments. It agreed `SA-BROWSER-DEADLINE` stays and found no breaking RPC change.

### Twelfth alignment intake — 2026-11-20

Scient Agent is aligned with Oh My Pi 19.0.1.

- Frozen owned `main`: `7b91cb1139e5d16c5ff9beb26500a07c8190b367`.
- Accepted source baseline: OMP `18.22.0`, `3e8cff3b7ce19a805c11a26a6dd1703066435851`, tag `omp-sync/v18.22.0`.
- Target: OMP `19.0.1`, `f40f335845f0b136453d12fec8d6057011082766`, under `refs/upstream-tags/v19.0.1`: 961 commits across four releases (18.22.1, 18.22.2, 19.0.0 and 19.0.1), changing 3,378 files.
- Inventory: the 38 commits of the accepted replay, replacing all three generated commits, and the 6 commits on `main` after the `sync:` import:
  - Into `SA-RELEASE`: the actions bump (#74) and the flake quarantine (#76). Into `SA-POLICY`: the definition of done (#70, 4 commits).
  - Folding was checked first on the 18.22.0 base: that replay's tree equals frozen `main`.
- Replay: `replay/omp-v19.0.1`: generators, identity, 34 contracts in ledger order (33 active, one upstreamed), wording and RPC clients.

| Step | Result |
|---|---|
| Identity generator | Upstream renamed its crates (`crates/pi-natives` is `crates/natives`, and so on), so the rules naming Rust files follow. 19.0.0 runs every shared background process (the tiny model, embeddings, word prediction, language servers, the blob broker, disassemblers, services) in one per-user daemon. Its directory, TCP address and re-exec hand-over (`OMP_DAEMON_DIR`, `OMP_DAEMON_TCP`, `OMP_DAEMON_RESUME`) and the disassembler worker token (`OMP_DISASM_WORKER_TOKEN`) are now `SCIENT_AGENT_*`; the variables of the brokers the daemon replaced left the rule with them. New rules: the shell and its TypeScript resolver hand internal URLs unresolved to `scient-agent` (they exempted `omp`), the `local://` fallback moved to `local-root.ts`, and the new `omp-resource` and `omp-remote-edit` temporary folders are Scient Agent's. 639 files renamed. The daemon's own files follow the config root with no rule: `run/daemon` (`getDaemonDir`, a `baseRootSubdir`), its socket or pipe through the existing rules. |
| Contract commits | Four conflicts. `SA-RELEASE`: upstream changed the workflows and Nix files it removes. `SA-MAC-GRANT`: a new module line beside the hook. `SA-USAGE-RESET`: upstream now bounds usage-limit bookkeeping by three seconds; the hook stays after `markReached`, and a timeout records the provider's hint alone, counted from the response. `SA-CONTEXT`: eval documentation readable without the eval tool. |
| Wording generator | Six rules follow the crate renames. 505 files rewritten. |
| RPC generator | Regenerated the schema and TypeScript, Python, Rust and Go clients. |
| Hooked files upstream changed | 49 of 86, most by the crate renames; reviewed against every ledger contract. |
| Footprint | 235 marker blocks, 649 lines, in 86 files, from 234, 643 and 86 at the eleventh intake: `SA-USAGE-RESET` adds two blocks for upstream's bookkeeping timeout, and `SA-WORKER`'s hooks moved from the two worker clients upstream rewrote to the daemon's build and its test. |

Decisions:

| Change | Why |
|---|---|
| `SA-WORKER` adapted | The launch tags it carried are gone with the workers' own processes. The daemon names its build by Oh My Pi's package version and the binary's file time, and a newer build has an older daemon re-exec into it, which stops the inference and prediction units. Two Scient Agent releases on one Oh My Pi release share that version, so their order came down to file times, and a reinstalled older release could look newer. The daemon's build now leads with Scient Agent's release (`daemon/build.ts`), and upstream's build test expects it. Retiring the contract was considered first and rejected for that case. |
| `SA-PROMPT-CACHE` kept | 19.0.0's bridge compaction runs while a run is streaming and commits at a mid-run boundary; it reuses the background compaction Scient Desktop already shows. Desktop's idle compaction follows `cache_warming_stopped` after the run, so the two do not overlap. |
| Daemon and Desktop's process reaping | Desktop stops what an agent's process tree left running when a thread stops. On macOS the daemon was seen with PID 1 as its parent and a session of its own while the agent that started it still ran, so it is not in that tree; the brokers it replaces were started the same way. |
| Not adopted | `SCIENT_AGENT_DAEMON_DIR` and `SCIENT_AGENT_DAEMON_TCP` can still point outside a host's root: Desktop drops every inherited `SCIENT_AGENT_*` variable and sets only the root and its own switches (`SCIENT_AGENT_HOST_PAGES`, `SCIENT_AGENT_ENABLE_SOURCES`), and a `.env` outside the root cannot set them, as for the broker overrides before. `mcp.evalNamespaces` (off by default) would move Scient's service catalog into eval namespaces; Desktop does not turn it on. The WebKit engine stays in `~/.o2/lib/abkit`, which upstream shares with Tern on purpose. |

**RPC changes for Desktop.** Protocol versions stay 1 and 2. `cache_warming_start` and `cache_warming_end` carry `method` (`prewarm` or `replay`). `handoff` now runs as background compaction and answers with empty data, without the `savedPath` it returned before; Desktop does not send it. **Desktop compatibility needs a Desktop change**: every shipped Desktop refused this build, because its Scient Agent target required the stock Oh My Pi provider's major, 18. [Scient Desktop #1034](https://github.com/ScientFactory/scient-desktop/pull/1034) gives Scient Agent its own upstream range (18.2.8 or newer on 18 or 19) and accepts product majors 0 and 1. This build is released as **1.0.0**: older Desktops stop below 1.0.0, so they keep 0.1.13 instead of installing a release they would refuse. The release check now enforces it (see Release). *Superseded on 2026-11-24:* Scient Desktop now accepts any Scient Agent release that offers RPC v2 and passes its test run, with no Oh My Pi major and no version ceiling, and the release check no longer maps Oh My Pi majors to product majors; the `compatibility` job checks what Desktop needs instead (see Release).

**Known failures.** A probe (branch `probe/pristine-1901`, [run 44643479068](https://github.com/ScientFactory/scient-agent/actions/runs/44643479068)) ran each bucket on untouched 19.0.1 and on the replay `7ca5ec2110`, on Scient's runner type, concurrency and per-test ceiling: `coding-agent-native` 8 times each, the other five twice each. Its logs were read test by test with `upstream-tests.ts`'s own judge.

| Test | Untouched 19.0.1 | Scient's replay |
|---|---|---|
| A cancelled bash job's TERM cleanup | 3 of 8 | 0 |
| A pipe shell exits 143 when terminated | 3 of 8 | 2 of 8 |
| A pseudo-terminal shell goes on after an interrupt | 2 of 8 | 1 of 8 |
| A timed-out tool activation; an interactive bash PTY's start | 1 of 8 each | 1 of 8 each |
| Startup with a broker that stays unreachable; closing an owned page by id; five `browser-tab-worker-startup` renderer-crash tests (one run) | 1 of 8 each | 0 |
| `bash-host-urls` and `bash-url-filesystem`: Scient Agent's own URLs | 0 | 8 of 8 |
| Spotlight's waitlisted account (`coding-agent-ui`) | 0 of 2 | 2 of 2 |
| PDF page screenshots in Chromium; a relay tab Chrome detached | 0 | 2 of 8 each |
| A pseudo-terminal shell is the terminal's shell; a page load stopped mid-goto | 0 | 1 of 8 each |

The first five rows are the twelve tests listed for 19.0.1. The next two were Scient defects, fixed in the identity generator: the shell's TypeScript resolver still exempted `omp`, and two upstream tests named the program as `omp` (a stand-in executable, and Spotlight's User-Agent, which is `APP_NAME/<version>`). The PDF and relay-detach tests are quarantined (see Flake quarantine): upstream's tests, in code no Scient hook touches; the relay one plays the extension's side itself. The last two are not listed, and a recurrence takes a rerun. One untouched `coding-agent-native` run also had two errors outside any test, which nothing excuses. The 18.22.0 entries lapsed.

#### Local checks

On macOS arm64 with Bun 1.4.4 and the repo-pinned November nightly:
- Identity and wording `--check`, the script tests (88) and `check:ts` pass. Scient's own tests pass: `coding-agent` 127, `utils` 16, `natives` 8, `ai` 4.
- 318 Oh My Pi test files around the hooks upstream changed (RPC, sessions, cache warming, usage limits, auth, the SDK, live voice, xd and computer tools, the relay): 3,652 pass, none fail. The daemon's tests: 105 of 108 pass; a hint single-flight case, a blob index case and a two-process start time out on this Mac (the last passes alone), and all three passed in every one of the probe's 16 `coding-agent-native` runs.
- Replay-mode divergence verification passes: 38 commits, all three generated commits equal their generators.
- Compiled macOS arm64 executable: `--runtime-info` reports OMP 19.0.1 at the full pin above, RPC `[1,2]`, `hostCommands` `apps` and `dictate`. Compiled isolation passes, and the hosts contacted on startup are v0.1.13's seven. `capability-check.ts` against v0.1.13 passes every case.
- Real model turns over RPC, with the app's OpenAI Codex and Anthropic sign-ins copied into a throwaway root (no OpenRouter): a reply, a shell call, a subagent, a cancelled run, and the session resumed in a second process, on `openai-codex/gpt-6-luna` and `anthropic/claude-haiku-5-5`.
- Scient Desktop's live suites (`OMP_QUALIFY_TARGET=scient`, Desktop `main` `6eb2b0dc8b`): the unchanged Desktop refuses the candidate in every session. With Desktop #1034's acceptance, the candidate and v0.1.13 fail the same 13 of 34 cases and no other (this machine's Ollama lacks the custom-model fixture's model, no stock `omp` runs beside it, and the Scient extension fixture's tool does not load in either).

Not run locally: Rust tests and Oh My Pi's six buckets in full. CI builds and checks the six platforms and runs the six buckets.

Review: Codex reviewed the replay three times. The first review found the two new temporary folders shared with a stock `omp`, the TypeScript resolver's `omp` exemption, the usage-limit timeout dropping the provider's hint, and the file-time ordering that made `SA-WORKER` stay; all four were fixed. It also argued that the daemon directory and TCP overrides, the eval namespaces and the WebKit folder needed changes; the "Not adopted" row says why they did not. A Codex debate chose the 1.0.0 product major over a catalog contract revision for the Desktop gate. The second review found the Desktop resume and manifest gaps fixed in #1034, and the hint's time anchor, fixed; its recheck was clean but for the manifest's `updatedAt`, fixed. A third review, after the merge, covered the changes made after that recheck. It found the RPC and environment statements above overstated, and the release step's example out of date; all fixed. It also found the Git view's GitHub avatar lookup sending `omp` as its User-Agent, a leak since before this alignment, now `scient-agent` through the identity generator. It argued that a known failure should also match a failure signature; that was not taken: each entry is pinned to the exact upstream commit and was seen failing on untouched upstream, and a signature drawn from one to three observed failures would fail a run on the next flake that ends at another assertion. It argued that the relay quarantine's signature also matches a reattach that is really broken; that was not taken, as the unquarantined relay tests that re-adopt a tab Chrome detached take the same reattach path and would fail, and release runs ignore the quarantine.

### Thirteenth alignment intake — 2026-11-24

Scient Agent is aligned with Oh My Pi 19.1.1.

- Frozen owned `main`: `f14e2de41f8b96fdfd87c7229da12038752f05fc`.
- Accepted source baseline: OMP `19.0.1`, `f40f335845f0b136453d12fec8d6057011082766`, tag `omp-sync/v19.0.1`.
- Target: OMP `19.1.1`, `31ffee513f27a01bba7d4dfbe12bae239cdc646a`, under `refs/upstream-tags/v19.1.1`: 1,070 commits across two releases (19.1.0 and 19.1.1), changing 1,535 files.
- Inventory: the 38 commits of the accepted replay, replacing all three generated commits, and the 37 commits on `main` after the `sync:` import. They fold as follows:
  - #78 into the generators and `SA-RELEASE`.
  - #79 (Codex plugins, and MCP status and sign-in for a host) into a new `SA-CODEX-PLUGINS`, `SA-PRODUCT`, `SA-DISCOVERY` and `SA-CHATGPT-APPS`.
  - #80, #81 and #82 into the new `SA-DAEMON-REJOIN`, `SA-DAEMON-OPEN-LEASE` and `SA-LSP-ACQUIRE-DISCONNECT`.
  - #83 into `SA-RELEASE`.
  - Folding was checked first on the 19.0.1 base: that replay's tree equals frozen `main` before #83.
- Replay: `replay/omp-v19.1.1`: generators, identity, 38 contracts in ledger order (36 active, two upstreamed), wording and RPC clients.

| Step | Result |
|---|---|
| Identity generator | An audit of every name 19.1 added found that a stock `omp` and Scient Agent would share several, now renamed:<ul><li>The Chrome native-messaging host the relay extension connects to: `sh.omp.browser` is `com.scientfactory.agent.browser`. It is one registration per name, so the last product to install would own the other's launcher.</li><li>The variables the native host hands its session (`PI_PANEL_RELAY_URL`, `PI_BROWSER_RELAY`, `PI_SESSION_ORIGIN`).</li><li>Chrome's profile backups (`.omp-backup`).</li><li>The page overlay's element, which each extension removes by tag.</li><li>The side panel's copied resume command.</li><li>Image temp files named by content, and the Binary Ninja runner's staging folder.</li></ul>Upstream now registers MCP OAuth clients as "Codex"; Scient Agent keeps its own name, which a person sees on the consent screen. Two upstream tests keep upstream text that a fixed value depends on: the extension path Chrome hashed, and the overlay's upper-case tag. 666 files renamed. |
| Contract commits | The real conflicts:<ul><li>`SA-RELEASE`: workflows and Nix files it removes.</li><li>`SA-NATIVE-CACHE`: upstream's loader rewrite.</li><li>`SA-ASK-FORM`: the form opt-in removed.</li><li>`SA-RELAY-CONNECT`: the relay moved to a native host.</li><li>`SA-CONTEXT`: `xd://` replaced by tool commands.</li><li>`SA-CODEX-PLUGINS`: MCP moved into the daemon.</li></ul>The rest were the ledger and the guide's table rows, which follow from the replay order. |
| Wording generator | Its rules now also keep 19.1's prompt-perturbation pool in step with the prompts they reword, including the system-prompt opener the pool matches. 538 files rewritten. |
| RPC generator | Regenerated the schema and TypeScript, Python, Rust and Go clients. |
| Footprint | 363 marker blocks, 1,144 lines, in 109 files, from 333, 1,230 and 105 on frozen `main`. |

Decisions:

| Change | Why |
|---|---|
| `SA-NATIVE-CACHE` adapted | Oh My Pi 19.1.1 supplies content-hash extraction and the lazy x64 baseline fallback. Scient keeps the host-root rule and limits a matching binary to its embedded candidates because an addon beside the executable or in a shared folder can carry the same version stamp. Each load refreshes its addon's folder, and cleanup waits a week so concurrent releases can extract and open their own addons. The hooks stay inline because upstream loader tests copy the loader without Scient modules. |
| `SA-ASK-FORM` adapted | 19.1 sends the ask tool's whole HTML form to every RPC host and dropped `set_form_dialog`. A host that enables `set_ask_dialog` (Scient Desktop) still gets the form on its one ask card; other hosts get upstream's form. |
| `SA-RELAY-CONNECT` retired | 19.1.1's extension talks to its native host over one native-messaging port, claimed synchronously, and drops a stale hello by its link epoch, so the stranded-tab race of #75 cannot recur. |
| `SA-CONTEXT` adapted | 19.1 replaced `xd://` devices with tool commands but still lists every mounted command in the prompt: a 15-service, 200-tool roster is about 48 kB of rows. The catalog now lists each described service once within the same name budgets, about 6 kB for that roster. `help://services/<key>` gives a service's tools and exact commands. The computer manual loads on demand. Eval hides only the commands grouped into a service row. Scient Desktop's guidance follows the agent's Oh My Pi version ([Scient Desktop #1106](https://github.com/ScientFactory/scient-desktop/pull/1106)). |
| `SA-CODEX-PLUGINS` adapted | MCP servers moved into Oh My Pi's per-user daemon. Servers the `codex-plugins` source imports run on the in-process host whatever `mcp.shared` says, as they ran before. One tool call's deadline then stays in the session's own monotonic clock, and a bound sign-in or an `envInherit = []` child never sits in a unit another session or product could adopt. Imported units, probes and catalogs also include the complete launch environment and bound credential ID in their identity, so they stay isolated when ordinary servers use the same local host. Ordinary servers follow upstream's sharing setting. One timer bounds each call across retries. The local endpoint and transport writers check its expiry, including before handing a frame to native stdio. `mcp list` probes live, past the cached catalog, so it reports an expired sign-in. |
| Not adopted | An identity audit noted that Scient Agent and a stock `omp`, given the same custom extension `--dir` by hand, would write into it before checking which product owns it. That needs a person to point both products at one folder. |

**RPC changes for Desktop.** Protocol versions stay 1 and 2. 19.1 adds remote model controls (model picker, thinking level, role, continue, abort while delivering queued messages), which Desktop does not use yet. The `ask` tool's form reaches Desktop on its ask card as before. Tools run as bash commands report as `bash`, with dispatch records in `details.toolCommands` and the exit code in `details.exitCode`; Scient Desktop reads both from #1106 on. **Desktop compatibility:**
- Scient Desktop 0.6.32 and later run this build. They accept Oh My Pi 18 or 19, and #1105 drops the major check entirely.
- Their model guidance and tool cards need #1106, so this release waits for a Desktop release with #1106.
- Desktops up to 0.6.31 refuse a build on Oh My Pi 19 and keep 0.1.13.

**Known failures.** A probe (branch `probe/pristine-1911`, [run 45475034030](https://github.com/ScientFactory/scient-agent/actions/runs/45475034030)) ran each bucket on untouched 19.1.1 and on the replay `ef70086b0c`, on Scient's runner type and per-test ceiling: `coding-agent-native` 8 times each at concurrency 4 (Scient's CI runs it at 2, so timing failures may be more frequent here than in CI), the other five twice each.

| Test | Untouched 19.1.1 | Scient's replay |
|---|---|---|
| 13 relay and background-tab tests (`browser-relay-tab-isolation`, `browser-background-input`) | 8 of 8 each | 8 of 8 each |
| A pipe shell exits 143 when terminated | 4 of 8 | 0 |
| `fill` ends with key events on a field that searches on them | 3 of 8 | 5 of 8 |
| A session in another OS process served by the same daemon MCP server | 2 of 8 | 1 of 8 |
| A PTY interrupt; a covered Tern element; a cancelled bash job's TERM cleanup | 1 of 8 each | 0 |
| Two more relay-tab tests that name the product | 8 of 8 | 0 |
| Native loader paths, prompt-perturbation coverage, Chrome's authenticator, the overlay host, eval names, a bash widget's trace | 0 | 8 of 8 or 2 of 2 |
| A relay tab Chrome detached | 0 | 3 of 8 |

- The first five rows are nineteen of the twenty-one tests listed for 19.1.1.
- The two product-naming relay tests are listed too: they passed on the probe's replay, but fail on the final replay in CI as they do untouched.
- The next row were Scient defects, all fixed in the replay:
  - Upstream's loader tests copy `loader-state.js` without Scient's module beside it.
  - The wording rules reworded prompt lines the perturbation pool covers.
  - Two renames reached recorded test values.
  - Eval hid undescribed MCP tools.
  - Scient's default of no shell trace was not opted out of by a test that inspects one.
- The relay-detach test stays quarantined. It has now failed only on Scient's replay at two alignments (2 of 8, then 3 of 8), so it is likely Scient's, and is under investigation, not renewed blindly.
- The 19.0.1 entries lapsed.

#### Local checks

On macOS arm64 with Bun 1.4.4 and the repo-pinned November nightly:
- Identity and wording `--check`, the script tests (89) and `check:ts` pass. Scient's own tests pass: `coding-agent` 187, `utils` 16, `natives` 1, `ai` 4.
- Replay-mode divergence verification passes: 42 commits, all three generated commits equal their generators.
- Compiled macOS arm64 executable:
  - `--runtime-info` reports OMP 19.1.1 at the full pin above, RPC `[1,2]`, `hostCommands` `apps`, `dictate` and `mcp`, and `enableSources` `claude-plugins` and `codex-plugins`.
  - The isolation check passes; the hosts contacted on startup are v0.1.13's seven.
  - `capability-check.ts` against v0.1.13 passes every case, including the live RPC v2 negotiation.
- Scient Desktop's live suites (`OMP_QUALIFY_TARGET=scient`, Desktop `main` with #1106): the candidate and v0.1.13 fail the same 12 of 31 cases and no other. The causes are this Mac's Ollama lacking the fixture model, the Scient extension fixture's tool not loading, and the harness not implementing `stopDelegatedTasks`.

Not run locally: Rust tests and Oh My Pi's six buckets in full. CI builds and checks the six platforms and runs the six buckets.

A final Codex review of the whole replay found:
- an imported server could share an ordinary server's in-process unit, and so its inherited variables;
- a compiled binary could fall back to a same-version addon beside it;
- two same-version builds could prune each other's fresh addon folder;
- Chrome showed the extension as `omp`.

All four were fixed, and the deadline hooks shrank from 716 to 605 lines in the MCP files. Not taken:
- **A stdio frame queued in the native writer past its deadline:** the contract stops a call before it is handed over, and JavaScript cannot withdraw a queued frame.
- **The relay's native host on upgrade:** upstream's documented step, reloading the extension once, applies to every user.
- **A failure signature per known failure:** as at the twelfth intake.

Review: each part was written by a Codex worker and reviewed here before the next. The parts were:
- the `ask` card;
- the relay retirement;
- the tool-context port, in three parts;
- Codex plugins on the daemon, in five parts;
- the identity audit;
- the probe's Scient-only failures.

### Fourteenth alignment intake — 2026-11-28

- Frozen Scient Agent main: `60403bd1e8cd811540384704dd978b093d038114`.
- Accepted Oh My Pi base: `v19.1.1` at `31ffee513f27a01bba7d4dfbe12bae239cdc646a`. Scient replay: `4ed6489f1b`. Import checkpoint: `28cb8c28836f9b1117aab0a8f2c62227dfff7680`.
- Target: Oh My Pi `v19.2.1` at `b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac`. The incoming range has 643 commits. The existing product version in `scient.json` stays at the source value. The release workflow selects the published version.
- Desktop qualification: `30a02761c1301a3c716bd0fa582cf34243c73e5f`. The previous published comparison binary was Scient Agent v0.2.0. The pull request records the exact candidate commit and tree. Hosted CI and publication are separate steps.

| Scient changes | Disposition |
|---|---|
| Post-import CI and release changes | Retained the Bun 1.4.5 pin (`ad7e7eb52a`), native cache reuse (`4df893ca69`), shared and parallel platform checks (`5154eeef5b`), and required Linux x64 compatibility (`60403bd1e8`). Kept Scient's workflow authority and excluded upstream's new stale issue and PR closer. |
| Post-import responsiveness and Windows policy | Retained the two Desktop-style launches (`6fe357703a`) and the asynchronous Windows lookup, UTF-8 response, bounded waits and diagnostics (`1a93b1a6e7`, `5dfdcc08d3`, `dc316ae395`, `2afa74f64e`, `2161254a29`). The smoke now requires plugin discovery and the Windows policy outcome in the conversation and requires discovery to stay off in the restricted first launch. Kept the evidence from `118c4bbcdd`. |
| Shared dev ChatGPT account | Replayed the private Unix broker and its credential and environment boundaries (`42e0af32ac`). |
| Upstream fixes | Retired `SA-HINT-STORE` (`86f14bf836`, upstream `6756add71f5e`), `SA-DAEMON-OPEN-LEASE` (upstream `758714ee5618`), `SA-LSP-ACQUIRE-DISCONNECT` (upstream `094eec3c64`), and `SA-BROWSER-DEADLINE` (upstream `9ad5cd9307`). Kept `SA-DAEMON-REJOIN`. |
| RPC, custom models and sign-in | Upstream `8f6cd5955d` makes `--no-tools` restrict the session and reject explicit extensions. The current Desktop's isolated RPC UI probe passes one explicit `scient-custom-models.mjs` module. Scient admits that file only with the Desktop host flag and the probe's full isolation flags. The file can register models. Ambient discovery and extension tools stay disabled. Otari is reported as a pasted-key sign-in. |
| Existing Scient contracts | Adapted the cache-warming event, ask forms, command catalog, MCP sign-out and plan imports to their new paths and types. Codex-bound OAuth keeps its configured scope and resource. Unbound OAuth follows upstream's scope step-up. Preserved the shell-trace default and the assertions that still exercise it. Replayed the other active contracts in ledger order. |
| Generated files | Rebuilt identity, wording and RPC bindings. Updated identity and wording rules for the reactive TUI, notification defaults, composer preview, and system-prompt perturbation pool. |

The intake reviewed the upstream history and changed files, with detailed review of Scient's release, state, RPC, authentication, extension, terminal and native-loading seams. The pinned 19.1.1 CI quarantine entries do not apply to 19.2.1.

#### Local qualification

- macOS ARM64, Bun 1.4.5. The native addon and compiled binary built. `CI=1 bun check` exited successfully. The Rust compiler reported two inherited syntax-definition paths it could not checksum for incremental dep-info. The lint and type checks passed.
- Scient and focused upstream tests passed: 92 script tests, 253 coding-agent tests, 81 AI tests including Otari, 16 utils tests and 3 native tests. Replay verification regenerated all three outputs. Two compiled probes embedded different valid 19.2.1 addon bytes, answered in one shared root and kept independently hashed cache directories.
- The compiled isolation and responsiveness checks passed. The restricted launch reached ready in 1,524 ms and the conversation in 145 ms. The slowest state answers were 12 ms and 56 ms. `--runtime-info` reported the full upstream pin and both RPC versions.
- With a loopback model, the compiled binary negotiated RPC v2, continued a v0.2.0 session, rolled back to the pre-upgrade snapshot, read a Skill, ran JavaScript and shell code, wrote an artifact and completed two overlapping subagents. Both the candidate and stock Oh My Pi 18.22.0 also answered RPC at the same time in separate state roots.
- Against the pinned Desktop, 175 focused adapter and managed-runtime tests passed. The built candidate passed the custom-model discovery and refresh regressions, loopback MCP authority and turn usage. The live managed-runtime exercise staged the real binary using a local download fixture, qualified its version and RPC startup through the production code, and left it active when the next download failed. Settings was captured in the terminal at normal and narrow widths in light and dark.
- The candidate and v0.2.0 both warn on empty-profile model discovery, fail the two stock-OMP cases in Desktop's coexistence harness, and time out in the same background Stop fixture. The candidate completed the other two background continuation cases. The full-model case was skipped because the local Ollama has no model. Live provider sign-in, Rust tests, the full upstream suite, Linux and Windows wait for their applicable qualification. Desktop's separately installed Oh My Pi target admits 18.x. This source alignment does not change that policy.

Hosted Linux native CI caught the replay's build-directory timestamp update propagating a read-only filesystem error on a cache hit. The native-cache contract now preserves upstream's read-only behavior for both directory levels and refreshes writable folders. The focused native suite passed 17 tests after the fix. [Initial CI job](https://github.com/ScientFactory/scient-agent/actions/runs/46171703410/job/141065949642)

Grok 4.7's independent review caught an Otari login regression. RPC requires the sign-in link before ordinary input, and Otari asked for the region first. The replay now emits Otari's key portal before asking for the region. The original compiled binary rejected the login. After the fix, a synthetic RPC sign-in selected a custom region, submitted a loopback URL and key, and confirmed the credential was stored.

The save-card relay integration test failed twice on the Ubuntu runner when a blocked test frame left Chrome refusing debugger reattachment. Backported Oh My Pi's fixture correction in `78610b49482b6bf9cc720de79981718d8f5fda33`. The test checks the submitted document and its frames before navigating the same tab and verifying exactly-once reporting and redaction. Both password-manager cases passed five consecutive local runs. [GitHub rerun](https://github.com/ScientFactory/scient-agent/actions/runs/46177413789/job/141093035681)

### Fifteenth alignment intake — 2026-12-01

- Frozen Scient Agent main is `e5bb472150a846ed44af2c1b117bde857b4e4ac0`.
- The accepted base was Oh My Pi `v19.2.1` at `b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac`, imported at `d453d260cf6db06782c973061982a3442b86f643`.
- The target is Oh My Pi `v19.4.0` at `b28a3d938dfc2dc51a94c4e068e7f5041f77379a`, with 2,717 incoming commits. This intake uses the published release. The release workflow chooses the Scient Agent product version.
- Desktop qualification uses `0aa188fdf0dde6061452e0ac07ae278f338fd8af`. The previous published comparison binary is Scient Agent v0.2.0.

| Previous Scient changes | Disposition |
|---|---|
| CI routing, caching and Windows ARM64 Bun setup | Retained `80b8a808c4`, the CI part of `8ac44c0818`, `3b78bc3f5e` and `7698d1a13f`. Excluded the new upstream Bun cache workflow together with other upstream publication and automation workflows. |
| Image ordering and native embed path | Replayed the vision dispatch part of `8ac44c0818` and adapted `88dbfe6a30` to the consolidated native fixture. |
| Codex stream watchdog | Folded `1426a30dba`, `2ca5e5e680` and `44c9dff8c8` into the consolidated upstream tests. The virtual clock still checks the body watchdog and the released header deadline. |
| Chrome relay | Reapplied the frame polling from `19b7aad479` in the upstream save-card fixture and retained the one-retry and sandbox checks from `854d4b6321`, `eb6c971fd9` and `c2f1d00670`. |
| Anthropic native compaction | Retained the oversized-history guard and regression fixture from `e5bb472150`. |

The replay keeps the Scient product's identity, state roots, release workflow, explicit Desktop custom-model startup, account sign-out, command catalog and opt-in Claude and Codex plugin imports. It adapts the Unix broker to upstream's shared resolver, preserves native precedence for disabled plugin entries, and presents yes/no decks through the existing Desktop ask dialog. Upstream's OS credential vault uses separate entries for each canonical agent database in Scient. The layout keeps rotation of one profile from replacing another profile's key. The previous release can continue to read transcripts, but cannot read new encrypted credential rows until this release decrypts those rows.

Upstream integrates the daemon reconnect wait in `112c5ec5be`, the native cache refresh and the earlier save-card fixture correction. The legacy Cloud Code Assist schema workaround is retired because upstream removed its transport in `8203466db6`. The separate Antigravity CLI remains; Desktop already excludes both variants from Scient Agent sign-in. Other removed foreign home-directory readers follow upstream's migration path, and the intentionally supported Claude and Codex plugin registries retain their live opt-in behavior. The wording generator no longer patches the removed paraphrase pool, and the context templates use the new prompt syntax. Identity, wording and RPC bindings are regenerated separately.

Local checks used Bun 1.4.5 and a newly built macOS ARM64 addon and executable. The TypeScript, state isolation, and responsiveness checks passed. A loopback fixture negotiated RPC v2, resumed a v0.2.0 conversation, rolled back its snapshot, loaded a skill, ran JavaScript and shell, and finished two overlapping subagents. Targeted source tests covered the virtual-clock watchdog, native embedding, profile key isolation with a fake vault, the Deck RPC response, and both repaired sign-in regressions. The stock OMP adapter has its own supported-version gate. Hosted CI records the multi-platform result separately.

### Sixteenth alignment intake — 2026-12-03

- Frozen Scient Agent main is `acd6bd8860e1c83cf5582e2030ec7083c1adf057`.
- The accepted base was Oh My Pi `v19.4.0` at `b28a3d938dfc2dc51a94c4e068e7f5041f77379a`, imported at `3c7840c6bfb4b2b14fcb9d81c14055cf5f9b1c11`.
- The target is Oh My Pi `v19.4.2` at `fc690c544c205744005b58e890d0592726500290`, with 1,234 incoming commits. The release workflow chooses the Scient Agent product version. The previous published binary is Scient Agent v0.2.0.

| Previous Scient changes | Disposition |
|---|---|
| CI overhaul (`a071b71a62`, `eb9ed9a52a`, `463b679e3f`, `c655310e50`, `acd6bd8860`) | Folded into SA-RELEASE, with `c655310e50`'s test changes folded into the contracts they test. The x86-64 baseline and AVX2 addon builds, their artifact names and the baseline isolation launch are gone: upstream `25a1c0e12e` ships one x86-64-v2 addon per x64 platform and removes `PI_NATIVE_VARIANT`. Each platform now builds and caches one addon. |
| Session continuation tie-break backport | Retired as upstreamed: `v19.4.2` carries `e84479c766`. |

Upstream changes that reached Scient's hooks:

- **Native loader.** `25a1c0e12e` replaced the loader's local `hasEmbedded` with `embeddedFile` and refreshes the version and build folders inside one `try`. SA-NATIVE-CACHE's candidate hook reads `embeddedFile`, and its tests use `extractEmbeddedAddon` and `pruneStaleEmbeddedAddons`. Scient's read-only folder test is dropped with the code it tested. Upstream's test makes the version folder read-only, so a read-only build folder alone is no longer tested.
- **Sign-in list.** `get_login_providers` now leaves out logins held back with `isLoginListed` (`f2c2e60490`). SA-AUTH no longer builds its own list. It adds its fields (kind, store, stored, emails) to upstream's entries, so the filter applies to hosts too. Its test reads custom sign-in hooks from `authProviders()`, since `71c481d4e0` removed `authHookNames`.
- **MCP timeouts.** `71c481d4e0` removed `createMCPTimeout`, which only tests used. Its monotonic-clock hook goes with it. SA-CODEX-PLUGINS' tool deadline stays in `resolveMCPRequestDeadline`, `requestWithInput` and the host link, beside upstream's new request capabilities.
- **Named secrets.** Upstream's new `user_secrets` store in `agent.db` shares the OS-vault cipher. SA-CREDENTIAL-VAULT passes it the database path, so named secrets use the same per-database key that rekeying reseals them under.
- **Local engine probes.** Oh My Pi now probes a keyless custom provider's server with `GET` requests (`/v1/models`, `/version` and others). The capability check's fake model server answers them with 404.
- **Edit tracking.** Upstream's new file-change privacy test builds the `omp` XDG folders by name. The identity generator renames them as it does in Oh My Pi's other XDG tests.
- **ACP session start (new contract).** Oh My Pi's ACP agent sends its session-start updates 50 ms after a new session, and nothing caught a write that landed after the client had closed. On Scient's GitHub-hosted Linux runners, Oh My Pi's dispose test failed with that unhandled rejection twice in a row; delaying the command list reproduces it locally. SA-ACP-BOOTSTRAP-CLOSE catches and logs it, as the call beside it already does.
- **Turning encryption off.** With `auth.encrypt: false`, upstream also decrypts named secrets, while their store keeps encrypting new ones when the vault is available. Scient keeps upstream's behaviour.

- **Footprint.** 496 marker blocks, 1,845 lines, in 135 Oh My Pi files, from 504, 1,876 and 136 on frozen `main`. The single native addon, the upstreamed tie-break, the additive sign-in hook and the dropped MCP timeout hooks account for the drop. The named-secrets vault hook and SA-ACP-BOOTSTRAP-CLOSE add one block each.

Identity, wording and RPC bindings are regenerated separately. No `KNOWN_FAILURES` entry is carried over. One is added for Oh My Pi's browser test for a modal dialog covering a date field, which untouched v19.4.2 fails.

Local checks used Bun 1.4.5 and a newly built macOS ARM64 addon and executable. The TypeScript, replay divergence, state isolation and responsiveness checks passed, as did Scient's own tests in `utils`, `natives`, `ai`, `coding-agent` and `scripts/scient`. Hosted CI records the multi-platform and upstream suite results.

### Seventeenth alignment intake — 2026-12-05

- Frozen Scient Agent main is `7c51b3d39aa2d342d675e899d2e64f6124d98771`.
- The accepted base was Oh My Pi `v19.4.2` at `fc690c544c205744005b58e890d0592726500290`, imported at `7c51b3d39aa2d342d675e899d2e64f6124d98771` (tag `omp-sync/v19.4.2`).
- The target is Oh My Pi `v19.4.4` at `a9fcb2a51bc7fc9f35796d872ade47c9298e114e`, with 424 incoming commits (19.4.3 and 19.4.4). The release workflow chooses the Scient Agent product version. The previous published binary is Scient Agent v0.2.0.

| Previous Scient changes | Disposition |
|---|---|
| ACP session-start close (SA-ACP-BOOTSTRAP-CLOSE) | Retired as upstreamed: `v19.4.3` carries `72f7778e11`, the same `.catch` on the bootstrap updates. |
| RPC output spool cap (SA-RPC-SPOOL) | Adapted. `v19.4.4` caps the spool at 128 MiB of undelivered output, merges streaming deltas while the host lags, and stops delivery that stalls for 30 s while closing (`#21437`, for Scient's proposal `#16139`). Scient's 2 GiB cap and `PI_RPC_SPOOL_MAX_BYTES` are retired; Scient Desktop never set the variable. The folder named for the owning process and the sweep of killed agents' spools stay, since Oh My Pi removes a spool only on a normal exit. |
| Modal-dialog browser test (`KNOWN_FAILURES`) | Retired: `v19.4.3` fixes `tab.type()` into a field whose focus handler hands focus on (`72f7778e11`). |
| Native cache reclaim on Linux (new, SA-NATIVE-CACHE-RECLAIM) | Backported from upstream `main` `843f973b6d`. `v19.4.4`'s in-use probe counted a same-user process whose memory map it cannot read as holding a cache, and `systemd --user` is one, so on desktops, WSL and GitHub-hosted runners no idle cache was ever removed. Oh My Pi's own cache tests failed on Scient's Linux CI. Only the probe's condition is backported; upstream's refactor of the probe and its tests is not. |

Upstream changes that reached Scient's hooks:

- **Native addon cache.** `v19.4.4` no longer removes an extracted addon a running process still has loaded (`b427e8bee1`), and removes idle folders through `removeIdleNativeCache`, after a 10-minute grace. SA-NATIVE-CACHE keeps its week for folders of other builds on the same Oh My Pi version, ahead of upstream's idle removal, so a running build is now kept by both rules.
- **MCP enable and disable.** `/mcp enable` and `/mcp disable` now handle servers limited to other platforms. SA-CODEX-PLUGINS' check that an imported Codex plugin server is not written to a config file joins upstream's new condition.
- **Workflows.** Upstream changed its `ci.yml` and `nix/bun.nix`; both stay deleted.

- **Footprint.** 495 marker blocks, 1,848 lines, in 134 Oh My Pi files, from 496, 1,845 and 135 on frozen `main`. The upstreamed ACP fix and the retired spool cap remove two blocks and one file; the native cache reclaim backport adds one.

Identity, wording and RPC bindings are regenerated separately. No `KNOWN_FAILURES` entry is carried over or added.

Local checks were the replay divergence check. Hosted CI records the TypeScript, isolation, multi-platform and upstream suite results.

### Recurring cadence

Check upstream releases at least weekly and before each Scient Agent release; use a daily read-only digest if OMP's pace warrants it. Prepare one bounded release alignment at a time, with urgent security/compatibility fixes handled sooner. Monitoring reports movement; it never merges code or advances accepted pins. This repository currently has release/build CI, **not an automated upstream monitor**. The procedure above is manual until a separately implemented read-only monitor and accepted receipt/checkpoint format exist.

## Build

Needs Bun 1.4.4 or newer, `rustup` with the pinned toolchain and components in `rust-toolchain.toml`, CMake and Ninja. Ensure that toolchain's `cargo`, `rustc` and `rustfmt` precede a separate system Rust installation on `PATH`; a Homebrew stable compiler can otherwise be selected by the native build's child processes. The identity and wording generators run that `rustfmt` too: a stable `rustfmt` ignores `rustfmt.toml`'s unstable options, so its output differs from CI's and the generated commits fail there.

```sh
bun install --frozen-lockfile
bun run build:native                          # Rust addon for this machine
bun --cwd=packages/coding-agent run build     # packages/coding-agent/dist/scient-agent
```

## Checks

```sh
bun scripts/scient/rename-identity.ts --check   # no OMP state name is left in the source
bun scripts/scient/rename-wording.ts --check    # the agent's words name Scient Agent
bun scripts/scient/divergence-check.ts --footprint   # every divergence is generated, owned or marked; how much there is
bun test scripts/scient                         # the checker's own cases
bun run check:ts
CI=1 bun run check:rs                         # force checks even on a clean committed tree
CI=1 NEXTEST_TEST_THREADS=1 bun run test:rs    # native desktop-input tests share a machine lock
bun --cwd=packages/utils test test/scient      # Scient's own tests; also natives, coding-agent and ai
bun scripts/ci-test-ts.ts all                   # Oh My Pi's TypeScript tests, as its CI runs them
bun scripts/scient/isolation-check.ts packages/coding-agent/dist/scient-agent
```

`isolation-check.ts` starts the built binary in empty home directories, with every OMP state variable pointing at a decoy and a proxy recording what it tries to reach. It fails if the agent writes its own state outside its config root, follows one of OMP's variables, touches an OMP home, hands its shell a variable that would steer a stock `omp`, or contacts an OMP service or update source unasked. It prints the hosts contacted. It does not limit what a task may write or reach.

It runs without a model, so it covers startup, the RPC handshake and the agent's shell. Scient Desktop's live suites (`OMP_QUALIFY_TARGET=scient`) cover model turns, subagents, background work and sessions against the same executable.

`capability-check.ts` accepts absolute candidate and previous-binary paths. Run its controller with a disposable HOME as well. It uses isolated child roots and a loopback model stub, and retains synthetic fixture receipts for inspection. It exercises actual native Skill reads, JavaScript eval, shell artifacts, two concurrent children, old-session upgrade and pre-upgrade-snapshot rollback. It does not call a paid model or validate hosted-model judgment. For Desktop coexistence, use a **stock OMP** binary in `OMP_QUALIFY_BINARY` and the native candidate in `SCIENT_AGENT_QUALIFY_BINARY`; `OMP_QUALIFY_TARGET=scient` is for the separate common-suite run, not the coexistence suite.

Oh My Pi's TypeScript tests run in CI on Linux against Scient's tree as upstream's CI ran them: its six test buckets and its CLI smoke test (`upstream-tests`), plus product-relevant native suites omitted by upstream's default collector (`src/edit/auto-repair.test.ts` and `test/extensibility/legacy-pi-grep-tool.test.js`). Each workflow run restores the shared `omp-test-timings.json` snapshot once in `test-timings-base` and publishes it as a run artifact (falling back to an explicit empty snapshot on a miss) so every shard, partial rerun, and timing merger sees identical file weights; passing pushes to `main` merge per-shard deltas onto that snapshot outside `CI passed`. A release waits for `upstream-tests`. A generator renames what an upstream test expects together with the code it checks, so a passing suite means Scient's names reached both.

Each bucket runs through `scripts/scient/upstream-tests.ts`, which invokes upstream's `scripts/ci-test-ts.ts` unchanged. When no `KNOWN_FAILURES` entry matches the exact Oh My Pi commit in `scient.json` and no unexpired `ci-quarantine.json` row is active (or on a release run, which takes no quarantine), the wrapper runs upstream's quiet `--only-failures` mode directly so tens of thousands of passing lines do not flood logs. When at least one known failure or active quarantine row applies, it passes `--full` so Bun's own counts can be checked against every named failure. Either way, the job log cuts lines over 4,000 characters, because GitHub takes minutes over a very long one; the check reads them in full. A failed bucket passes only if every failure is waived by a matching entry. Anything else fails the job:
- a test the list does not name;
- an entry recorded for a different commit, so every alignment checks its entries again;
- a chunk that crashed, was killed, or names no test;
- an error outside any test;
- a chunk whose Bun fail count differs from the failures it names;
- a report the script cannot read in full.

One `KNOWN_FAILURES` entry is active for 19.4.2: Oh My Pi's browser test for a modal dialog covering a date field. Untouched v19.4.2 fails it on macOS every run, and Linux CI fails it intermittently, because the date field does not take focus. The job sets the 120-second per-test ceiling upstream's CI sets.

Portable checks (`rename-identity --check`, `rename-wording --check`, `check:ts`, portable `scripts/scient` tests, and native-free suites including `packages/omptype` and `packages/browser-relay`) run immediately on Linux in `fast-checks` without waiting for native builds. Scient's package suites live in `test/scient/` folders and run independently on macOS (`darwin-arm64`) alongside the platform-sensitive `utils` and `natives` suites so a failure in one group never masks the others.

The macOS native test process preloads `scripts/scient/macos-spelling-ready.ts`. AppKit can return no spans when its first XPC request times out during spelling-service startup; the preflight requires the service to identify a known misspelling within three probes before running the unchanged tests. Persistent unavailability fails qualification. This provisions the CI fixture; it does not retry failed tests, change runtime results, or qualify cold-service startup behavior.

### Flake quarantine

`KNOWN_FAILURES` is for tests that fail on untouched Oh My Pi. A flaky test that fails on Scient's tree, on content that also passed, can be quarantined instead. The rule is the one Scient Desktop's `Check` follows (owner decision, 2026-11-17).

- **Exact match.** A row names one test and a signature: text the failure's own output must contain, between the test before it and its `(fail)` line. The same test failing another way still fails the job, and so does everything `KNOWN_FAILURES` never excuses (a crash, an error outside any test, a report that does not add up).
- **Still visible.** The test still runs. Each quarantined failure is printed as a warning and listed in the job summary with its row.
- **Expiry.** Every row has an owner and expires 7 days after it was quarantined. From the next day (UTC) its failures fail the job again, unless the cause is fixed (the fix removes the row) or the owner extends it.
- **Releases.** A release run (`release: true`) takes no rows, so a release ships only from a run without a quarantined failure.
- **The rows** are in `scripts/scient/ci-quarantine.json`; each row's id and expiry must also be in the table below (a test checks this). The daily CI care task adds each occurrence (date, run link, running count) to its row.

No active quarantine rows. (Expired 19.0.1/19.1.1 rows were retired after their November 2026 expiry.)

## Definition of done

Report work as done only when all of these hold on the final head. Without a pull request, the handback carries what the pull request would.

- `bun check` and the focused tests of the changed area pass, and so do the checks above that the change touches: `divergence-check.ts` for any change to an Oh My Pi file, and the generators' `--check` for names and wording.
- A change to a page or screen the agent shows (sign-in pages, the stats dashboard, the terminal) has before/after screenshots in the pull request, light and dark where the screen has both, checked against Scient Desktop's [UI checklist](https://github.com/ScientFactory/scient-desktop/blob/main/docs/internals/web-ui.md#ui-checklist) and attached as its "Screenshots in a PR" describes.
- Every link a reader can follow that the change adds (docs, messages, pull request text) was fetched once and works.
- The pull request says, for macOS, Linux and Windows, what ran there and what is still unproven. The six-platform CI proves the build and the isolation check on each system, not behavior that differs between them.
- The pull request names its review and result in the template's Review section.
- The delivery the task allowed is complete. Without pull request authorization, the handback names the branch, head and what is still owed. Merge only when authorized, on the head that had its review, after `gh pr checks <number>` shows every job green, `CI passed` included, which `main` requires (`gh pr merge <number> --rebase --match-head-commit <sha>`). Rerun a failed job the change cannot have caused once; if it fails again, report it instead of merging.

## Release

`.github/workflows/scient.yml` builds and checks every platform on every push to `main`, every manual run, and every ready pull request into `main`: macOS (Apple silicon and Intel), Linux (x86-64 and ARM64, glibc) and Windows (x86-64 and ARM64), each on its own GitHub-hosted runner, each with the isolation check and the responsiveness check (`scripts/scient/responsiveness-check.ts`: started as Scient Desktop starts it, with plugin sources on and a Codex config present, first as Desktop qualifies a runtime in a fresh home, within Desktop's 30 s, then as a Desktop conversation starts in that home, within Desktop 0.6.34's 8 s, the agent must report `ready` in time and answer each of 24 `get_state` requests sent 250 ms apart within 2 s). Draft pull requests run a fast Linux path (`fast-checks`, `divergence`, Linux x64 binary, compatibility, and `upstream-tests`) and report under `Draft CI passed (Linux only)` — never under `CI passed` — without tying up shared Mac runners unless labeled `ci:full` (which triggers a full run immediately; unrelated labels are ignored without cancelling active CI); marking the pull request ready for review runs the full six-platform matrix and publishes `CI passed`. Linux x64 and macOS arm64 also re-run workspace type checks against the freshly installed generated native declarations (`packages/natives/native/index.d.ts`). The first step stamps the commit into `packages/coding-agent/src/scient/build-id.ts` (`scripts/scient/stamp-build-id.ts`), which `--runtime-info` reports; a build made elsewhere reports `source`. Each binary carries one native addon; on x86-64 it is Oh My Pi's x86-64-v2 build. Before an addon is cached and embedded, `scripts/scient/strip-native.ts` strips the symbol tables and debug information the `local` cargo profile leaves, as Oh My Pi strips its release addons: Apple's `strip -x -S` on macOS, which keeps the arm64 linker signature valid, and `strip --strip-unneeded` on Linux. Windows keeps that information in separate `.pdb` files, so its addons are left as built.

Each platform's addon build computes its build-input key first and restores an exact addon cache (`scient-native-node-v5-*`) before installing Rust/Ninja/Bun dependencies, so cache hits skip tool setup completely. Pushes and manual runs on `main` warm the shared base cache; pull requests save misses into their own PR-scoped cache (`refs/pull/<n>/merge`) so repeated pushes on the same PR reuse built addons without affecting `main` or other PRs. Cargo build directories stay off the Actions cache to leave room for finished addons. GitHub Actions artifacts carry the compiled addons and generated declarations to the platform build. Linux x86-64 shares its addon with Oh My Pi’s tests and the compatibility check. The coding agent native test bucket runs in three shards through Oh My Pi’s runner, with two concurrent chunks per runner.

The macOS builds are signed by upstream's `scripts/ci-macos-sign.sh`, unchanged, on a Linux runner (it uses a pinned `rcodesign`): ad hoc on every run, so the signing path is exercised by every ready pull request. A separate job then runs the signed bytes on their own macOS runner: checksum, `codesign --verify --strict`, `--version`, the isolation check and the responsiveness check (skipped on the unsigned build step to avoid duplicating them). An unsigned macOS build is uploaded under an `unsigned-` name and can never reach a release. Compression runs per platform inside `scient-platform.yml` as soon as each target's final binary is ready (overlapping `verify-macos` on macOS rather than waiting behind the slowest platform in the matrix): Linux x86-64 compresses and verifies its final binary on every run, and all six targets do so on pushes, manual runs and ready PRs that change packaging or unclassified paths. The required `CI passed` check verifies every selected job and allows `platforms` to skip only when `full-platforms` is `false`.

A release follows Scient Desktop's order: the version is the run's input, it is checked first, and the tag comes last. No pull request bumps a version.

1. Run the workflow manually on `main` with `release` set: `gh workflow run scient.yml --repo ScientFactory/scient-agent --ref main -f release=true`. Leave `version` blank to release the next patch after the latest published release, or give the next minor or major (`-f version=0.2.0`). The version is the product's own: it follows no Oh My Pi number and carries no compatibility rule. What a shipped Scient Desktop needs is checked by the `compatibility` job, which every run and every release waits for: the build names itself `scient-agent` and negotiates RPC v2, and `capability-check.ts` resumes and continues a thread the latest published release wrote. Scient Desktop accepts any Scient Agent release that passes this (from Scient Desktop 0.6.34; 0.6.33 and earlier still check the Oh My Pi major). A release keeps everything a shipped Desktop uses, and adds features as capabilities a host may ignore (`hostCommands`, `enableSources`), so a Desktop that is not updated keeps a working agent and only lacks the new features.
2. Its first job (`scripts/scient/release-version.ts`) refuses a version that does not come right after the latest published release, or that a tag carries already, before any build starts. Each build writes the version into its own checkout's `scient.json` (`--stamp`) and checks that the binary reports it. The run signs the macOS builds with the Developer ID, notarizes them and refuses an ad-hoc signature. Only when every job passed does it check the version again and draft a GitHub release with every binary, its zstd copy (`<binary>.zst`) and the SHA-256 of each, targeting the commit it built.
3. A person publishes the draft. Publishing creates the `v<version>` tag on that commit; a draft has no tag.

A version whose run failed, or whose draft was not published, is not used up. Fix `main` and run the release again with the same version (blank picks it again): its draft replaces the unpublished one. Never skip to a later version for a retry. A failed job can also be rerun in the same run. Do not publish a draft while a release run of the same version is running: that run deletes the old draft just before it drafts its own, and GitHub cannot limit a deletion to drafts. A `v<version>` tag pushed by hand on a version that was never published blocks it; the release run says so, and the tag is deleted before running again.

The release job copies the release files to `downloads.scientfactory.com/scient-agent/v<version>/` (Cloudflare R2; secrets `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and variable `R2_DOWNLOADS_BUCKET`), overwriting the copy of a draft it replaces. Scient Desktop's catalog takes only published releases. Desktop downloads that copy first and falls back to the GitHub release, and its catalog publishes a version only after every copy matches the digest. Desktop prefers the zstd copy, about 40% of the binary's size, unpacks it and checks the binary's SHA-256; it falls back to the binary itself, and Desktops that predate the copies download only the binary. The selected compression jobs make the copies with `zstd -19 --long=27` and checks that each unpacks to its binary: Desktop allows a window of at most 2^27 bytes, and the check unpacks with the same limit. A manual run of the workflow with `developer-id` set signs and notarizes without drafting a release; use it to qualify the signing secrets before a release run. Not built yet: Linux with musl (Alpine). The Windows builds are not code-signed.

Signing uses the same five repository secrets, in the same form, as Scient Desktop's release: `CSC_LINK` (the Developer ID Application certificate as a base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (the App Store Connect `.p8` key's text), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`.
