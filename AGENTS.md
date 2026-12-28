# Development Rules

<!-- scient(SA-POLICY): begin - Scient owns fork policy. -->
**Scient Agent** is Scient’s fork of Oh My Pi (OMP). Start with [SCIENT.md](SCIENT.md)
for how to isolate changes, verify them and deliver a PR. Find the relevant
contract in the [change map](scient/changes.md). Use `scient-agent` for
`omp` in upstream examples. For worker smoke checks use `bun run ci:test:smoke`.
<!-- scient(SA-POLICY): end -->
## Default Context

This repo contains multiple packages, but **`packages/coding-agent/`** is the primary focus. Unless otherwise specified, assume work refers to this package.

**Terminology**: When the user says "agent" or asks "why is agent doing X", they mean the **coding-agent package implementation**, not you (the assistant). The coding-agent is a CLI tool — questions about its behavior refer to code in `packages/coding-agent/`, not your current session.

### Package Structure

|Package|Description|
|---|---|
|`packages/ai`|Multi-provider LLM client with streaming support|
|`packages/catalog`|Model catalog: bundled models.json, provider descriptors, model identity/classification|
|`packages/agent`|Agent runtime with tool calling and state management|
|`packages/coding-agent`|Main CLI application (primary focus)|
|`packages/tui`|UI library: reactive JSX nodes, terminal and native (TSP) renderers, terminal driver, text, theme|
|`packages/natives`|Bindings for native text/image/grep operations|
|`packages/stats`|Local observability dashboard (`omp stats`)|
|`packages/omptype`|ArkType-compatible schema validation with a lazy JIT runtime|
|`packages/utils`|Shared utilities (logger, streams, temp files)|
|`crates/natives`|Rust crate for performance-critical text/grep ops|
|`site`|omp.sh landing + docs (React/Vite; own install, not a workspace member); `bun run site:deploy` → Cloudflare Pages|

**Catalog import convention**: code in this repo imports catalog _values_ (bundled models, model-thinking helpers, identity, descriptors, model manager/cache) from `@oh-my-pi/pi-catalog/<module>` — never via `@oh-my-pi/pi-ai`. The pi-ai barrel re-exports only the model/effort _types_ its own signatures use (`Model`, `Api`, `ThinkingConfig`, `Effort`, …); type-only imports of those from `@oh-my-pi/pi-ai` are fine.

<!-- scient(SA-POLICY): begin - Replace OMP contribution gates and distinguish conventions from runtime requirements. -->
## Pull requests

Use [CONTRIBUTING.md](CONTRIBUTING.md) and the [PR template](.github/PULL_REQUEST_TEMPLATE.md).
Explain the change, why it matters and what you verified. Check the published
description for accuracy. The contributor is responsible for AI-assisted text.

## Code Quality

Follow nearby conventions where they fit. Prefer named types, static imports,
star exports in simple barrels, `#private` fields and `Promise.withResolvers()`.
Check library types when unsure. Preserve lazy loading where startup cost or
runtime compatibility matters. For example, `cli.ts` defers the terminal UI
so workers and help commands start quickly.
<!-- scient(SA-POLICY): end -->
- **Prompts**: never build prompts in code (no inline strings, template literals, or concatenation). Prompts live in static `.md` files; use the Jinja-style template syntax (`{{ value }}`, `{% if %}`, `{% for %}`; see `packages/utils/src/template.ts`) for dynamic content. Import them via `import content from "./prompt.md" with { type: "text" }` — not `readFile`.
- **Judge questions**: one JSON file per feature (`src/prompts/judge/<feature>.json`) maps question ids to `{ instructions, criteria? }`. Load it with `judgeQuestions(file)` from `@oh-my-pi/pi-ai`; fill templated instructions with `renderQuestion(question, context)`. `criteria` sets the kind: a list of levels → score, omitted or `true`/`false` keys only → yes/no, any other labels → choice (`{}` when the caller supplies the labels). Choice labels and answer types come from the JSON keys.
- **Worker scripts**: workers re-enter the CLI entrypoint; never spawn separate worker entry modules. `cli.ts` declares itself as the worker host at startup (`declareWorkerHostEntry()` from `@oh-my-pi/pi-utils/env`) and dispatches hidden argv selectors (`__omp_worker_stats_sync`, `__omp_worker_tab`, `__omp_worker_js_eval`, `__omp_worker_tiny_inference`) before loading the command registry. Spawn sites use:
  ```ts
  import { workerHostEntry } from "@oh-my-pi/pi-utils";
  const hostEntry = workerHostEntry();
  const worker = hostEntry
  	? new Worker(hostEntry, { type: "module", argv: ["__omp_worker_<name>"] })
  	: new Worker(new URL("./<worker>.ts", import.meta.url).href, { type: "module" });
  ```
  When the process was started from the omp CLI — source `cli.ts`, npm-bundle `dist/cli.js`, or compiled binary — `workerHostEntry()` is `Bun.main` and the worker re-enters the single entry module, so no per-worker `--compile` entrypoints or bundle entries exist. Outside a CLI host (`bun test`, SDK embedding, standalone `omp-stats`) it returns `null` and the direct-module fallback loads the worker source. New worker kinds MUST add their selector to the dispatch table in `cli.ts` and keep the fallback branch.
  History: `with { type: "file" }` only copied the entry as a raw asset (workers crashed silently in compiled binaries — issues #1011, #1027), and the later literal-path + extra-entrypoint pattern required keeping spawn literals and two build scripts in sync (issue #1150). The smoke probe below is the live validation of this contract.
  Validate any new worker with the dedicated smoke probe: `omp --smoke-test` spawns the stats sync worker and the tiny-model subprocess, pings them, and exits — it's wired into `ci:test:smoke` and `scripts/install-tests/run-ci.sh` so binary, source-link, and tarball installs all exercise it. Add a sibling smoke if the new worker is on a different module graph.

<!-- scient(SA-POLICY): begin - Keep the repository-specific constraints behind the Bun examples. -->
## Central utilities and Bun

Reuse the domain helpers in `packages/coding-agent/src/utils/`, `@oh-my-pi/pi-utils`
and `@oh-my-pi/pi-tui`. They handle output caps, timeouts, caching and terminal
safety. Git and jj go through `@oh-my-pi/pi-natives/vcs` and
`src/utils/active-repo-context.ts` to avoid locks and interactive prompts.

Prefer Bun APIs where they fit. Use process control for long-running workers
and streaming protocols. The stream helpers `readStream` and `readLines` cover
ordinary reads. Keep blocking I/O out of async flows. Handle missing files on
the read itself with `isEnoent` to avoid a race between checking and opening.
<!-- scient(SA-POLICY): end -->
## Model/Provider Policy Lives in KDL

**NEVER hard-code model- or provider-conditional policy in TypeScript.** No `id.includes("claude")`, no model-name regexes, no per-model lookup tables (effort ladders, pricing, context windows, modalities, API routing, quirk flags). All of it belongs in the KDL rule tree at `packages/catalog/src/compat/rules/`, compiled by `bun run gen:compat` into the committed `rules.json` and resolved at build time via `resolveModelPolicy`/`buildModel`.

Ownership strata (see `src/compat/rules/README.md`):

- `taxonomy/*.kdl` — identity: class membership, families, revision extraction, reviewed overrides, suffix collapse.
- `classes/*.kdl` — model-lineage truths (behavior inherent to a model line, on any host).
- `providers/*.kdl` — deployment contracts (behavior a host imposes), plus documented exact-id residue.
- `runtime/behavior.kdl` — heuristics that run before/outside exact model lookup (`api-routes`, `model-limits`, `exclude-models`, `pricing-peer`, hosted defaults).

Rules for TS code:

- Branching on model identity in TS is allowed **only** through structured facts from `classifyModel()` (`class`/`family`/`revision`/effort facts) — never through string matching on ids, and prefer a KDL axis when one can express the policy.
- Discovery mappers map authoritative upstream fields as reported; seed neutral values only for fields the upstream omits or misreports **and** KDL explicitly owns via a correction axis (`input-modalities`, `cost-patch`, `limits-patch`, `context-window-floor`, thinking axes). Assert rule-owned corrections through `buildModel`; raw discovery specs remain the right assertion surface for parsing/normalization contracts.
- An id that no selector can isolate gets an exact-id `models` residue rule with a comment — never a special case in TS.
- Equal-rank rule overlaps throw `AmbiguousOverlapError` at resolve time; fix with an explicit `priority=` in KDL, not code.
- After editing rules: `bun run gen:compat` and commit `rules.json` alongside the `.kdl` change.

## Changing a Setting's Default

Changing the default of any setting shown in `/settings` MUST come with an entry in `DEFAULT_CHANGES` (`packages/coding-agent/src/modes/default-changes.ts`): after the update, omp asks users who set their own value whether to keep it or try the new default. Users on the default move to the new one without a question. `bun check` fails without an entry.

- Write four short texts for the user, in terms of what they will notice: `about` (what the setting decides), `before` (what omp does under the old default), `now` (what it does under the new one), `why` (why they might want the new default). Read the code behind both values first; NEVER guess from the setting's name or copy its description.
- `why` names a benefit for the user, not for the implementation. If the new default costs them something, say so in `now`.
- Keep `about` to one line and the rest short: everything must fit an 80x24 terminal (a test checks).
- Changed defaults are tracked per setting in `~/.omp/agent/seen-defaults.json` (never in `config.yml` or `CURRENT_SETUP_VERSION`) — do not bump `CURRENT_SETUP_VERSION` for a default change.
- For booleans and 2-value enums, any non-default override is prompted; for 3+ enums, strings, numbers, arrays, and records, only users whose value matches a prior default are prompted by default — pass `{ audience: "any" }` only when a new default warrants prompting custom-value users too.
- NEVER delete or edit the entry of a released change; append another. Old entries let users who skipped releases get accurate copy for their value.
- Changing a default again before its first change is released: update the unreleased entry's `now`/`why` (or append a second entry if a canary already shipped the intermediate default).
- Write `{ unannounced: "<reason>" }` instead of the texts only when nobody should be prompted (e.g. a silent or internal change where asking would not make sense).
- NEVER edit `packages/coding-agent/scripts/setting-defaults.json` to silence the check: it records the last release's defaults, and only the release script updates it.

## Shell Command Behavior Lives in the Builtins

**NEVER pattern-match bash command text in TypeScript** to detect, rewrite, or annotate what a command does (flag misuse, argument quirks, output fixes). Regexes and tokenizers over the raw string miss quoting, expansion, variables, aliases, and wrappers (`xargs`, `timeout`), and drift from the utility's real argument model.

Fix the command in its Rust builtin, `crates/builtins/src/<cmd>.rs`: `rewrite_argv` sees the expanded argv before clap parses it and can refuse with a usage error; `run` owns output and diagnostics. Derive flag facts (which options take values, aliases) from the utility's clap `Command`, never a copied table. Example: `refuse_grep_recursion` in `crates/builtins/src/rg.rs` rejects grep-style `rg -rn`.

## Generated Files

**NEVER edit `packages/catalog/src/models.json` directly.** It is generated from upstream sources (stencil.so, provider catalog discovery, OpenCode docs) by `packages/catalog/scripts/generate-models.ts` and the descriptors/resolvers in `packages/catalog/src/provider-models/`. Hand-edits get overwritten on the next regen. The same applies to `packages/catalog/src/compat/rules.json`, compiled from the KDL tree by `bun run gen:compat`.

To change an entry, fix the source:

- **Model/provider policy** (identity, thinking ladders, wire quirks, modality/limit/pricing corrections, API routing, roster exclusions) → the KDL tree in `packages/catalog/src/compat/rules/` (see the section above).
- **Provider catalog entries** (default model, discovery factory/flags) → the `CATALOG_PROVIDERS` table in `packages/catalog/src/provider-models/descriptors.ts`.
- **Discovery/request plumbing** (endpoint shapes, auth, response parsing) → the mappers in `packages/catalog/src/provider-models/openai-compat.ts`.
- **Generator wiring** (upstream merges, premium multipliers, post-processing order) → `packages/catalog/scripts/generate-models.ts`.

Regenerate with `bun run gen:compat` and/or `bun run gen:models` and commit the generated files alongside the source change. Add a regression test against the **rule/descriptor/mapper**, not the bundled JSON, so it survives upstream metadata shifts.

## Logging and CLI Output

Code that may run while the TUI, RPC, SDK, workers, or background runtimes are active MUST NOT use `console.log`/`error`/`warn`; it corrupts rendering or protocols. Use the centralized logger:

```typescript
import { logger } from "@oh-my-pi/pi-utils";

logger.error("MCP request failed", { url, method });
logger.warn("Theme file invalid, using fallback", { path });
logger.debug("LSP fallback triggered", { reason });
```

Logs go to `~/.omp/logs/omp.YYYY-MM-DD.log` with automatic rotation; `bun test` processes write theirs to a per-user `omp-test-logs-<uid>/` under the OS temp dir instead. Standalone CLI commands that exit without entering the TUI MAY use `console.*` or process streams for intentional user-facing output. Keep structured stdout clean. This exception is semantic, not filename-based; shared code must use `logger` or an explicit output sink.

## TUI Sanitization

All text displayed in tool renderers must be sanitized. Raw content (file contents, error messages, tool output) breaks terminal rendering: tabs → visual holes, long lines → overflow, paths → leak home directory.

**Rules:**

- **Tabs → spaces** via `replaceTabs()` (from `@oh-my-pi/pi-tui/text/width` or `src/utils/text-width.ts`).
- **Truncate** lines with `truncate()` (`@oh-my-pi/pi-tui/text/width`) / `truncateToWidth()` (`src/utils/text-width.ts`). Use `TRUNCATE_LENGTHS` constants (`src/utils/render-utils.ts`).
- **Shorten paths** with `shortenPath()` (`src/utils/render-utils.ts`; replaces home with `~`).
- **Preview limits** from `PREVIEW_LIMITS` (`src/utils/render-utils.ts`). No ad-hoc numbers.

**Apply to every render path**, not just the happy one:

- Success output (file previews, command output, search results).
- **Error messages** — these often embed file content (e.g., patch failure messages include unmatched lines). If a message contains file content, it needs `replaceTabs()`.
- Diff content (added and removed).
- Streaming previews.

### Streaming tool previews

Tool-call previews can have **multiple render paths**. If you add preview-only fields or depend on partially streamed args, update every path — not only the final renderer. Streamed argument buffers decode into display args via `decodeStreamedToolArgs` / `ToolArgsRevealController` (`modes/controllers/tool-args-reveal.ts`); both the live event path and transcript rebuilds must go through them — never spread provider-parsed `arguments` next to a raw `__partialJson` (parsed args lag the stream by a throttled parse window).

For the bash tool specifically:

- The pending preview may need raw `partialJson`, not just parsed `arguments`. Parsed args lag until a JSON object closes, which makes inline env assignments appear only at the end.
- Preserve preview-only fields (e.g. `__partialJson`) through `modes/controllers/event-controller.ts`, transcript rebuilds in `modes/utils/ui-helpers.ts`, and merged call/result rendering in `ui/transcript/tool-block.tsx`. Missing one path causes inconsistent previews.
- `ToolCall.#buildRenderContext()` (`ui/transcript/tool-block.tsx`) for bash must work even before a result exists — the renderer uses call args plus render context to show the command preview while streaming.
- Verify both live streaming and rebuilt transcript paths after any bash preview change. A fix in one path does not fix the other.

<!-- scient(SA-POLICY): begin - Explain what makes a local check trustworthy. -->
## Commands

Use [Scient's checks](SCIENT.md#checks). In a fresh worktree or after lockfile
changes run `bun install --frozen-lockfile`. Its prepare step generates the
export viewer and browser relay assets; Bun skips it when an `.npmrc` sets
`ignore-scripts=true`. A linked `node_modules` can resolve
workspace packages in another checkout and silently test the wrong code.

Use `bun check` for types and `bun run test:rs` for Rust. The latter covers
both nextest and doctests. See the maintainer guide for the Rust trigger.
<!-- scient(SA-POLICY): end -->
## Rust Build Profiles

Profiles live in the root `Cargo.toml`; `.cargo/config.toml` carries the settings Cargo.toml cannot express. Both are committed, so no local `~/.cargo/config.toml` is required.

|Profile|Use|
|---|---|
|`dev`|Default. Line tables for our crates, no debuginfo for deps, deps at `opt-level = 2`.|
|`release`|Shipping build: fat LTO, 1 codegen unit, stripped.|
|`local`|Fast local release iteration: thin LTO, 16 codegen units, incremental.|
|`profiling`|`release` codegen with symbols kept, for `perf`/`samply`/Instruments.|
|`ci`|Thin LTO, no debuginfo, stripped.|

**Never set `split-debuginfo = "off"` on a profile that has debuginfo.** On Mach-O the linker never merges DWARF into the executable — it writes a debug map (`N_OSO`) pointing at the `.o` files, and `"unpacked"` is what keeps those files. With `"off"` every backtrace frame in our own crates silently loses `file:line`; the `panicked at foo.rs:3` header still prints (that is `#[track_caller]`, not debuginfo), which makes the loss easy to miss. `ci` may use `"off"` only because it sets `debug = false`.

`embed-metadata = false` (in `.cargo/config.toml`) keeps crate metadata in `.rmeta` instead of duplicating it into every rlib — measured 196 MB → 130 MB on a reqwest-sized graph at identical build times. Its accepted spelling is toolchain-coupled; keep it in sync with `rust-toolchain.toml`.

Rejected, with measurements, so nobody re-litigates them: **sccache** (cannot cache incremental, bin, or proc-macro crates — measured slower than not using it), **mold** (ELF-only; no Mach-O support), and **`panic = "abort"` on `dev`** (Cargo ignores `panic` for the test profile, so the whole dep graph builds twice — 131 MB → 214 MB).

<!-- scient(SA-POLICY): begin - Scient owns verification, merges and releases. -->
## Testing Guidance

Name the failure a user or caller would notice. Exercise the real boundary
and check the result, state transition or recovery. A useful test fails when
that behavior breaks even if the implementation changes completely.

Prefer a focused test near the affected package. Test exact bytes when a
consumer depends on them. Source-text searches, fixture echoes and snapshots
of incidental wording provide little evidence of behavior. Use a binary
smoke test when packaging or startup is the part at risk.

See [Scient’s definition of done](SCIENT.md#definition-of-done) and
[release procedure](scient/ci-and-release.md#release).
<!-- scient(SA-POLICY): end -->
