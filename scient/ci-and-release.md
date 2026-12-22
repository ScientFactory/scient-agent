# CI and release

## CI

[scient.yml](../.github/workflows/scient.yml) runs on pushes to `main`, manual dispatch
and selected PR events targeting `main`. A draft runs Linux x64 and reports
`Draft CI passed (Linux only)`. Mark it ready or apply `ci:full` for the full matrix
and the required `CI passed` result. Other label events are ignored.

- The full matrix builds macOS, Linux and Windows on x64 and arm64.
  [Native builds](../.github/workflows/scient-native.yml) reuse exact addon cache hits.
  Keep PR caches separate from the base cache used by releases.
- [Platform jobs](../.github/workflows/scient-platform.yml) stamp and verify the build ID.
  They check isolation and responsiveness on each target, using signed binaries on macOS.
  Linux x64 and macOS arm64 repeat type checks with generated native declarations.
  macOS arm64 also runs the utils and natives suites and the `test/scient` suites in agent,
  ai, browser-relay, catalog and coding-agent.
  The spelling preflight checks service readiness before native tests.
- Linux checks the generators, lint, formatting, types, portable tests, divergence,
  OMP test buckets and CLI smoke. The compatibility job runs the candidate against
  the latest published Linux x64 release using [the host probe](../scripts/scient/capability-check.ts).
- [Compression](../.github/workflows/scient-compress.yml) verifies a zstd round trip by
  SHA-256 with a 128 MiB window. Linux x64 always runs it. Other targets run it on
  pushes, manual runs and full PRs that change `scient-compress.yml`.
- `passed` checks the selected jobs. Timing-cache publication and release drafting
  are outside that gate. A green build alone cannot prove platform-specific behavior.

## Flake quarantine

[The OMP test wrapper](../scripts/scient/upstream-tests.ts) has two modes.

- Without active waivers it retries eligible failed chunks once, including every file
  in the chunk. A successful retry produces a warning and job summary. The upstream runner
  may retry Bun crashes first; the wrapper rejects reported chunk crashes, watchdog
  timeouts and repeat failures.
- With active waivers it evaluates the full report without retrying. Unmatched failures,
  errors outside tests and inconsistent counts block. Reserve `KNOWN_FAILURES` for
  failures reproduced on the exact upstream commit. Recheck them at each alignment.

For a test that both passed and failed on the same content, record the exact test,
failure signature, owner and seven-day expiry in [ci-quarantine.json](../scripts/scient/ci-quarantine.json).
Log each occurrence with its date, run link and count. Matches remain visible in warnings
and the job summary. After expiry (UTC) the ordinary failure rules apply unless the row is
extended. Remove fixed rows.
Release runs ignore quarantine rows.

## Release

1. A person starts a manual run on `main` after its push finishes building native addons.

   ```sh
   gh workflow run scient.yml --repo ScientFactory/scient-agent --ref main -f release=true
   ```

   Omit `version` for the next patch or supply `-f version=<x.y.z>` for the next minor
   or major. [Version checks](../scripts/scient/release-version.ts) reject existing tags
   and skipped versions. `skip-push-wait` allows duplicate native builds.
2. Each build stamps `scient.json` in its checkout. Releases sign and notarize macOS
   builds with Developer ID. To test signing alone, dispatch with `developer-id` true
   and `release` false. Ordinary macOS CI uses ad hoc signatures.
3. After `CI passed`, the release job rechecks the version, replaces any unpublished
   draft for it and drafts the binaries, zstd copies and SHA-256 files at the built
   commit. It then copies them to `downloads.scientfactory.com/scient-agent/v<version>/`.
   Wait for that upload to succeed. A draft can exist after a failed upload.
4. A person publishes the draft, creating the `v<version>` tag. Never publish while
   another run for that version can delete the draft. If a run fails, rerun the failed
   job or retry the same unpublished version from fixed `main`. Investigate a blocking
   tag before retrying. Never move a published tag.

## Post-publication Desktop qualification

Publishing a stable Agent release starts `scient-desktop-qualification.yml`. It sends
`scient-agent-release-published` to `ScientFactory/scient-desktop` with
`client_payload: {tag, sha, repository}`; `sha` is resolved from the published tag.
Desktop validates the published release and mirror before qualifying and promoting it.

This sender requires `DESKTOP_QUALIFICATION_TOKEN`, a scoped installation token or
fine-grained token with Contents:write on `ScientFactory/scient-desktop` for
`repository_dispatch`. Agent's `GITHUB_TOKEN` cannot dispatch across repositories.
Only R2 credentials were present during implementation: automatic notification is
blocked until this dependency is configured and a published-release run proves it.
A missing credential fails notification clearly without modifying released artifacts.
No secret or repository setting is created by this change.
