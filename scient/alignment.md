# Taking a newer Oh My Pi release

Check upstream at least weekly and before releasing. Monitoring is read-only.
Take one pinned OMP release per alignment PR. Pair it with a Desktop change only
when the host contract requires one.

## Prepare an intake

1. Confirm `origin` is `ScientFactory/scient-agent` and `upstream` is fetch-only
   `can1357/oh-my-pi`. Freeze Scient `main`, the old upstream commit in `scient.json`
   and the target tag’s full commit. Fetch the target into `refs/upstream-tags/`.
   Use separate clean replay and integration worktrees, away from running apps.
2. Inventory the delta from the old upstream pin to the accepted `omp-sync/v<version>`
   replay, then every Scient commit after the annotated tag’s `Scient-Checkpoint` on
   `main`. Mark each patch retained, adapted or retired with a reason.
3. Inspect the upstream range and affected contracts, especially state overrides,
   discovery, credentials, RPC, sessions, native builds and release automation.
   Keep OMP publication, updater, reporting and repository automation disabled.
4. Commit a receipt in `scient/alignments/<date>-v<version>.md` with the pins, inventory,
   resolutions, review coverage, checks and omissions. Distinguish source and Desktop
   qualification, merge and publication. Record final replay, tree, PR, merge and
   release references as they become available. See [a prior receipt](alignments/2026-12-11-v19.5.0.md).

## Replay and import

Start at the pinned OMP commit. Port generators first, regenerate identity, replay
hand-written changes in dependency order, then regenerate wording and RPC clients.
Fold later fixes into their contracts. Identify generated commits by their
`Scient-Generator` trailer. Give each hand-written replay commit a
`Scient-Divergence: <id>[, <id>…]` trailer covering every affected contract. Update the upstream
pin in `scient.json` and leave the product version alone.

Run the [relevant checks](../SCIENT.md#checks) and qualify the replay; on the replay branch
run `bun scripts/scient/divergence-check.ts --replay HEAD --footprint`. Preserve it as
`replay/omp-v<version>` on `origin` for CI. Import only into a **clean, disposable
integration worktree** at frozen Scient `main`. Stop if status prints anything.
The reset replaces the index and working files. Set `candidate` to the reviewed replay
SHA and `version` to the upstream version first.

```sh
git status --porcelain
```

```sh
git read-tree -u --reset "${candidate:?}"
git diff --cached --stat
git commit -m "sync: Oh My Pi ${version:?}"
git rev-parse 'HEAD^{tree}' "$candidate^{tree}"
bun scripts/scient/divergence-check.ts --replay "$candidate"
```

Both tree IDs must match. Compare the import’s changed paths with the upstream range.
Explain every extra path and check the inventory even for files both sides changed.
If `main` advances, fold its changes into the replay and requalify before merging.

After merge, verify the merged tree equals the replay tree. Preserve the replay with
an immutable annotated `omp-sync/v<version>` tag. End the message with
`Scient-Checkpoint: <full merged SHA>`. The checker starts ordinary PRs there.
The import copies a tree. The new upstream commit is an ancestor of the replay,
but the import alone does not add it to `main`’s ancestry.

## Known traps

- When `rust-toolchain.toml` moves, install the new nightly with its `rustfmt` component
  and put its `bin` first on `PATH` before running the generators. Another `rustfmt`
  changes generated Rust files, and the local check regenerates with it too.
- After rebuilding the replay's final commits (autosquash, dropping commits, regenerating),
  verify the result: keep a backup branch and compare its tree with the new one.
- A session test that expects a warm prompt cache needs a mock reply that names the model
  and reports positive cache usage. Otherwise the cache counts as cold and the head folds.
  Since 19.7.0 a test forces a fold with `forceHeadFold()`; `forcePromptRefresh` is gone.
- Desktop's live suites can fail locally for the previous release too. Run them against
  that release before blaming the candidate.

## Assistant guidance

The [wording generator](../scripts/scient/rename-wording.ts) replays Scient’s
[prompt changes](../scripts/scient/assistant-guidance.md) after the product and reader
wording. Each block pairs exact upstream lines with their replacement. If a match
changes or becomes ambiguous, review the surrounding instructions before updating
the block. Retire replacements that OMP now covers.

Keep OMP’s focused verification. Scient also needs to compute answers, reproduce
problems when necessary and distinguish drafting from acting. Compare the rendered
standalone and child prompts with the RPC prompt after Desktop adds its instructions.
Desktop owns tool routing. When behavior changes, compare coding correctness and
check cost with the previous build and try a data question, a study explanation
and a draft-only task.

## Qualification and rollback

- Recheck the target’s toolchain and affected upstream tests. Probe isolation against
  new state overrides and two native builds on the same OMP version.
- For local compatibility checks use a disposable home and absolute paths with
  `bun scripts/scient/capability-check.ts <candidate> <previous>`. The loopback model
  exercises real binaries, session upgrade and rollback to a pre-upgrade snapshot.
  It cannot establish live model behavior.
- Against a recorded Desktop commit and isolated homes, exercise managed installation,
  runtime identity, sign-in changes across processes, custom models, a real turn, Skills,
  MCP, code and artifacts, subagents, background completion, cancellation and resume.
  Check persisted Scient 0.1.0 sessions. For Desktop’s common suites set
  `OMP_QUALIFY_TARGET=scient` and point `OMP_QUALIFY_BINARY` at the candidate. Run
  coexistence separately with `OMP_QUALIFY_TARGET` unset, `OMP_QUALIFY_BINARY` at stock
  OMP and `SCIENT_AGENT_QUALIFY_BINARY` at the candidate. Full turns and managed downloads
  need their own opt-ins; report skipped cases.
- Record host work separately from inherited runtime changes. Require platform CI and
  artifact checks before [release](ci-and-release.md#release). Keep the previous binary
  and a pre-upgrade state copy. Test downgrade before relying on it for rollback.
