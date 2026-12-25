#!/usr/bin/env bash
# Builds the stock agent (upstream Pi) reproducibly, for mock mode, CI and the release gates.
#
#   scripts/build-pi.sh <dir> [version]    clone into <dir> (new or empty), check out the pinned commit, build
#
# version: 1.1.0 (default; the 0.5.0 gate's stock), 1.4.0 (the 0.6.0 gate's stock), 1.5.0 (the 0.7.0 gate's stock),
# 1.5.1 (the 0.8.0 gate's stock), 1.6.0 (the 0.10.0 stock), or 1.10.0 (the 0.11.x / 0.2.0 stock; CI's mock job).
#
# Why not `npm run build`: Pi's `npm run build` regenerates its model data (packages/ai/src/providers/data,
# gitignored upstream) from live catalogs before compiling. Those catalogs move on after a release: by late October
# 2026 they list models on APIs v1.1.0 does not know, and the regenerated data no longer type-checks. So the build is
# not reproducible from the commit alone.
#
# What this does instead: the source tarball upstream published with each release holds the commit's tree exactly,
# plus the model data generated at release time (v1.1.0: 2026-10-07; v1.4.0: 2026-10-22; v1.5.0: 2026-11-02; v1.5.1:
# 2026-11-09; v1.6.0: 2026-11-24). This
# script clones the pinned commit, downloads that tarball, checks its sha256, copies only its model data into the
# clone, and runs `npm run build:offline`, which compiles against that data and fetches no catalog.
#
# Note: the published runs' stock checkout was built on 2026-10-13 with `npm run build`, so its model data came from
# the live catalogs of that day. The runs do not depend on it: both arms use the bench's own models file
# (configs/models.openrouter-glm.json), whose provider entry defines the model under test.
set -euo pipefail

PI_REPO="https://github.com/earendil-works/pi.git"
DATA="packages/ai/src/providers/data"

dir="${1:?usage: scripts/build-pi.sh <dir> [version]}"
version="${2:-1.1.0}"
case "$version" in
1.1.0)
	PI_COMMIT="abe508e1b89912adde45528136c3221eb69acdd7" # Pi v1.1.0
	PI_SOURCE_SHA256="63b17b48b855e36e64c5013523acd48131ffcfa90ae48fe2f3e6fa9fe3d0da32"
	;;
1.4.0)
	PI_COMMIT="4a080252f06caf63a525d7873c5d94d3c23887e0" # Pi v1.4.0
	PI_SOURCE_SHA256="12b14a5d812e049a0b22449e2589ee7647c31f00f93bb97d8d25aff0e71920da"
	;;
1.5.0)
	# The tarball's tree equals the commit's apart from the model data it adds (checked 2026-11-07).
	PI_COMMIT="f9a26365568127461c47a07a37dcb42c140a3ac5" # Pi v1.5.0
	PI_SOURCE_SHA256="577ace662a466326d1a4b41f813579aeb5957679e796c577bae65820faea5d9a"
	;;
1.5.1)
	# The tarball's tree equals the commit's apart from the model data it adds (checked 2026-11-12).
	PI_COMMIT="dd30101cfc5b0609411dd80b6f93adbc14db14cf" # Pi v1.5.1
	PI_SOURCE_SHA256="157304c7d1273b53d1dfe9f533f7616bd43a9c3ba0154625fe23563ba0807dfb"
	;;
1.6.0)
	# Upstream Pi v1.6.0 release source tarball containing packages/ai/src/providers/data (checked 2026-12-01).
	PI_COMMIT="faac585884ae2c013a6b1400f3e9e77f10b34bac" # Pi v1.6.0
	PI_SOURCE_SHA256="14519e288e84e713629b220bb6ade6818e32d4ff23f205fd80a7cc49dedc413e"
	;;
1.10.0)
	# Upstream Pi v1.10.0 release source tarball containing packages/ai/src/providers/data (checked 2026-12-19).
	PI_COMMIT="23b38e60d3506a7fefc2b31db65e680f4d7a8350" # Pi v1.10.0
	PI_SOURCE_SHA256="72f70d8e9cfa430a7ab26761655e6e240fb706e7641af8377c481e2166b1a612"
	;;
*)
	echo "unknown version $version (1.1.0, 1.4.0, 1.5.0, 1.5.1, 1.6.0 or 1.10.0)" >&2
	exit 1
	;;
esac
PI_SOURCE_URL="https://github.com/earendil-works/pi/releases/download/v$version/pi-$version-source.tar.gz"
[ -e "$dir" ] && [ -n "$(ls -A "$dir")" ] && { echo "$dir is not empty; give a new directory" >&2; exit 1; }

git clone --quiet "$PI_REPO" "$dir"
git -C "$dir" checkout --quiet "$PI_COMMIT"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -sSfL -o "$work/source.tar.gz" "$PI_SOURCE_URL"
echo "$PI_SOURCE_SHA256  $work/source.tar.gz" | sha256sum -c --quiet -
tar -xzf "$work/source.tar.gz" -C "$work" "pi-$version/$DATA"
mkdir -p "$dir/$DATA"
cp -R "$work/pi-$version/$DATA/." "$dir/$DATA/"

(cd "$dir" && npm ci && npm run build:offline)
echo "built Pi $(node -p "require(require('node:path').resolve(process.argv[1], 'packages/coding-agent/package.json')).version" "$dir") at $PI_COMMIT with the v$version release's model data"
