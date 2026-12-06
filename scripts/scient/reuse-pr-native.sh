#!/usr/bin/env bash
# Takes the native addon that a merged pull request's own run built, when it is provably the addon this push
# would build, so the push to main does not build it again (a cold build is 10 to 58 minutes per platform).
#
# Used only by pushes to main, before the cache restore in scient-native.yml. It writes `reused=true` to
# $GITHUB_OUTPUT once the addon is in place. Every other outcome, including any error, leaves it unset and the
# job builds as usual.
#
# What makes the addon safe to take: the pull request must be merged into main from a branch of this repository
# (a fork's workflow could upload anything), the run must be that pull request's own successful run of
# scient.yml at its head, and the digest its job recorded must equal the one this job just computed. The digest
# covers the build workflow, the native sources, the runner image and the compilers, and is the key the cache
# uses for the same addon.
set -uo pipefail

: "${GH_TOKEN:?}" "${TARGET:?}" "${DIGEST:?}" "${CACHE_KEY:?}" "${GITHUB_REPOSITORY:?}" "${GITHUB_SHA:?}"
repo=$GITHUB_REPOSITORY
destination=packages/natives/native
addon="pi_natives.${TARGET/#windows-/win32-}.node"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

build() {
   echo "Building the addon: $1"
   exit 0
}

# When main's cache has the addon already, the restore takes it.
cached=$(gh api "repos/$repo/actions/caches?key=$CACHE_KEY&ref=refs/heads/main" --jq .total_count) || build "the cache list is unavailable"
[[ "$cached" == 0 ]] || build "main's cache has it"

heads=$(gh api "repos/$repo/commits/$GITHUB_SHA/pulls" \
   --jq ".[] | select(.merged_at != null and .base.ref == \"main\" and .head.repo.full_name == \"$repo\") | .head.sha") ||
   build "the pull requests of this commit are unavailable"
[[ -n "$heads" ]] || build "no pull request of this repository merged this commit"

for head in $heads; do
   runs=$(gh api "repos/$repo/actions/runs?head_sha=$head&event=pull_request&status=success" \
      --jq '[.workflow_runs[] | select(.path == ".github/workflows/scient.yml")] | sort_by(.created_at) | reverse | .[].id') || continue
   for run in $runs; do
      rm -rf "${work:?}/addon" "${work:?}/key"
      gh run download "$run" --repo "$repo" -n "natives-$TARGET" -D "$work/addon" || continue
      gh run download "$run" --repo "$repo" -n "native-key-$TARGET" -D "$work/key" || continue
      if [[ "$(tr -d '[:space:]' < "$work/key/native-key.txt")" != "$DIGEST" ]]; then
         echo "Run $run built a different addon: its key differs from this job's."
         continue
      fi
      if [[ ! -s "$work/addon/$addon" || ! -s "$work/addon/index.d.ts" ]]; then
         echo "Run $run has no $addon with its declarations."
         continue
      fi
      cp "$work/addon/$addon" "$work/addon/index.d.ts" "$destination/" || build "the addon could not be placed"
      echo "Took $addon from run $run, which built it for the pull request head $head."
      echo "reused=true" >> "$GITHUB_OUTPUT"
      exit 0
   done
done
build "no matching pull request run"
