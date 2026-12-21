# Scient Agent maintainer guide

Scient Agent is a general-purpose assistant built from Oh My Pi (OMP).
[scient.json](scient.json) pins the upstream release and commit. Its product version is
the default for local builds. The release workflow stamps its own checkout.

## Keeping Scient's changes apart

Find the [relevant contract](scient/changes.md) in [the ledger](scripts/scient/divergences.json).
Prefer the earliest option below that preserves the behavior and is easy to replay
on the next OMP release.

1. Use an existing setting, flag, environment variable, extension or plugin.
2. Generate mechanical changes. Use `scripts/scient/rename-identity.ts` for machine names
   and `scripts/scient/rename-wording.ts` for user and model text. Change matching test
   expectations in the same rule. If upstream moved the text, repair the rule.
3. Put Scient logic and tests in a `scient/` directory, such as
   `packages/coding-agent/src/scient/` or `packages/coding-agent/test/scient/`.
   Register new files under the contract’s `owned` paths.
4. For a hand-written hook, list the OMP file under `upstream`. Add a small import, call,
   guard or value beside existing lines. Leave surrounding code and formatting alone.
   Change an upstream test by hand only for an intentional behavior change. Mark the
   entire edit, including blank lines, with the contract ID and reason.

   ```ts
   // scient(SA-AUTH): begin - Pick up sign-ins completed in another process.
   ...changed lines...
   // scient(SA-AUTH): end
   ```

Use standalone comments in the file’s [syntax](scripts/scient/lib/markers.ts), including
`<!-- ... -->` in Markdown and `#` in YAML. Wrap strings and code blocks from outside.
Leave an empty block for a removal. Review which adjacent block owns a deletion.
Retire a hook beside a generated line during replay if removing it would look like an
unmarked deletion.

Register JSON pointers under `json`, removed files under `deleted` and exceptions that
cannot carry comments under `unmarked` with a reason. Record the disposition of
`upstreamed` or `retired` entries. Restore upstream content when dropping coverage.
Propose general fixes upstream and track any interim hook in the ledger.

## Branches and pull requests

- Keep `upstream` fetch-only. Bring in OMP and its dependencies through an
  [alignment](scient/alignment.md). Cover urgent security exceptions with a reviewed
  ledger entry. Never rewrite `main`, release tags or accepted alignment checkpoints.
- Keep history linear. Only rebase an unmerged PR branch you alone write to and that
  no other branch depends on. Regenerate output against the new parents and push with
  `git push --force-with-lease=refs/heads/<branch>:<observed-sha> origin HEAD:refs/heads/<branch>`.
  Repeat review and checks on the new head.
- Commit generator changes separately from their output. Give each generated commit
  a subject ending in `(generated)` and one trailer, `Scient-Generator: identity`,
  `Scient-Generator: wording` or `Scient-Generator: rpc`. Only the last may change
  the generated RPC schema and clients, including renames and removals. CI regenerates
  output from the parent.
- Merge up-to-date PRs by rebase. Add new required CI jobs to `passed.needs` in
  [scient.yml](.github/workflows/scient.yml).

## Build

Use Bun at least as new as `BUN_VERSION` in [scient.yml](.github/workflows/scient.yml), CMake, Ninja
and rustup with the [pinned toolchain](rust-toolchain.toml).
Put its tools first on `PATH`. A system `rustfmt` can change generator output.

```sh
bun install --frozen-lockfile
bun run build:native
bun --cwd=packages/coding-agent run build
```

## Checks

Run the checks the change needs. Leave full suites, builds and smoke tests to
[CI](scient/ci-and-release.md#ci) unless needed to exercise the change.

- For a fix, show how you detected the bug and verified the correction. Prefer the same
  reproduction before and after. For intermittent faults, control the trigger or compare
  traces of the failed and corrected behavior. Report any uncertainty.
- Run focused tests such as `bun --cwd=packages/utils test test/scient`.
  For checker changes, use `bun test scripts/scient/divergence-check.test.ts`.
- On committed changes run `bun scripts/scient/divergence-check.ts --footprint`; for a new
  alignment use its [replay mode](scient/alignment.md#replay-and-import). It reads commits
  only, not staged or unstaged edits. Explain any growth in upstream files in the PR.
- For names or wording run `bun scripts/scient/rename-identity.ts --check` or
  `bun scripts/scient/rename-wording.ts --check` as appropriate.
- `bun check` runs TypeScript and conditional Rust checks. To force Rust locally use
  `OMP_FORCE_RUST_TASKS=1 bun run check:rs` and
  `OMP_FORCE_RUST_TASKS=1 NEXTEST_TEST_THREADS=1 bun run test:rs` (requires cargo-nextest).
  The Scient workflow builds native code but does not run those Rust tasks.
- For binary isolation, run
  `bun scripts/scient/isolation-check.ts packages/coding-agent/dist/scient-agent`
  (add `.exe` on Windows). This probes startup, RPC and shell isolation. See
  [qualification](scient/alignment.md#qualification-and-rollback) for host and model tests.

## Definition of done

- Focused checks pass on the final head. Report skipped checks and remaining gaps. Verify
  each new reader-facing link. Fill in [the PR template](.github/PULL_REQUEST_TEMPLATE.md),
  including every platform and the review result. Without PR authorization, give the
  same evidence with the branch, head and outstanding work.
- For UI changes follow Desktop’s [UI checklist](https://github.com/ScientFactory/scient-desktop/blob/main/docs/internals/10_web-ui.md#ui-checklist).
  Attach before/after views in both themes where supported. New screens need only an
  after view. Wording-only changes need no screenshots. Humans decide the UI and check
  every user-visible change before merge unless the owner accepts an agent’s visual
  review for that PR.
- Merge only when authorized and checks are green, including `CI passed`. Pin the
  rebase merge to the reviewed head, for example with
  `gh pr merge <number> --rebase --match-head-commit <sha>`.
  Rerun an unrelated failed job once. If it fails again, report it and stop the merge.

## Release

A person starts the [release workflow](scient/ci-and-release.md#release) on `main`
and publishes its draft. Leave version bumps out of PRs.
