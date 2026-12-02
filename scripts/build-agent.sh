#!/usr/bin/env bash
# Builds an agent from a fresh clone of a pinned commit (review R5), for the release gate's candidate.
#
#   scripts/build-agent.sh <dir> <git repo> <commit>    clone into <dir> (new or empty), check out <commit>, build
#
# The clone never shares objects or files with the source (--no-local), so nothing built or left in the source
# checkout reaches the build. The build is `npm ci` (the lockfile, with its integrity hashes) and `npm run
# build:offline`, which compiles against the model data committed at that commit and fetches no catalog. The stock
# agent (upstream Pi) is built by scripts/build-pi.sh instead. `node src/cli.ts build` runs these and records a hash of
# the built tree, which a paid run checks before it starts.
set -euo pipefail

dir="${1:?usage: scripts/build-agent.sh <dir> <git repo> <commit>}"
repo="${2:?usage: scripts/build-agent.sh <dir> <git repo> <commit>}"
commit="${3:?usage: scripts/build-agent.sh <dir> <git repo> <commit>}"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "give the full 40-character commit, not $commit" >&2; exit 1; }
[ -e "$dir" ] && [ -n "$(ls -A "$dir")" ] && { echo "$dir is not empty; give a new directory" >&2; exit 1; }

git clone --quiet --no-local "$repo" "$dir"
git -C "$dir" checkout --quiet --detach "$commit"
[ "$(git -C "$dir" rev-parse HEAD)" = "$commit" ] || { echo "checkout is not at $commit" >&2; exit 1; }
(cd "$dir" && npm ci && npm run build:offline)
echo "built $(git -C "$dir" log -1 --format='%h %s') in $dir"
