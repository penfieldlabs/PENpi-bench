#!/usr/bin/env bash
# Secrets scan over this repository and any extra directories given (e.g. unpacked raw run data before it is
# published): gitleaks when installed (or GITLEAKS=<path>), plus grep checks for key-shaped strings, absolute
# home-directory paths and email addresses. Exits non-zero on any finding.
#
#   scripts/secrets-scan.sh [extra-dir ...]
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
gl="${GITLEAKS:-$(command -v gitleaks || true)}"
rc=0
targets=("$here" "$@")
if [ -n "$gl" ]; then
	for t in "${targets[@]}"; do
		echo "gitleaks (working tree): $t"
		"$gl" detect --no-git --source "$t" --config "$here/.gitleaks.toml" --redact --no-banner --exit-code 1 || rc=1
		if [ -d "$t/.git" ]; then
			echo "gitleaks (git history): $t"
			"$gl" detect --source "$t" --config "$here/.gitleaks.toml" --redact --no-banner --exit-code 1 || rc=1
		fi
	done
else
	if [ "${REQUIRE_GITLEAKS:-0}" = "1" ]; then
		echo "gitleaks is required (REQUIRE_GITLEAKS=1) but not installed" >&2
		exit 1
	fi
	echo "gitleaks not installed (set GITLEAKS=<path>): grep checks only"
fi
keys='sk-or-v1-[0-9a-f]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|\bsk-[A-Za-z0-9_-]{32,}|\bgh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer [A-Za-z0-9._~+/-]{20,}|https?://[^ /:@"]+:[^ /@"]{12,}@'
# Binary files are searched too (-a: a file with a NUL byte is not skipped). runs/ is left out of this repository only;
# a target given explicitly is searched whole, its runs/ included.
for t in "${targets[@]}"; do
	skip=()
	[ "$t" = "$here" ] && skip=(--exclude-dir=runs)
	# ${skip[@]+...}: an empty array under set -u is an error on bash before 4.4.
	if grep -rnaE --exclude-dir=node_modules --exclude-dir=.git ${skip[@]+"${skip[@]}"} -- "$keys" "$t"; then echo "key-shaped string in $t"; rc=1; fi
done
# In the repository itself: no absolute home paths and no email other than the fixture author's and the
# commit author's noreply address.
if grep -rInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=runs --exclude=secrets-scan.sh -- '/home/[a-z]|/Users/[A-Za-z]' "$here"; then echo "absolute home path in the repository"; rc=1; fi
if grep -rInoE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=runs --exclude=package-lock.json -- '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$here" | grep -vE 'fixture@e4\.invalid|@users\.noreply\.github\.com|@example\.invalid'; then echo "email address in the repository"; rc=1; fi
[ "$rc" = 0 ] && echo "secrets scan: clean" || echo "secrets scan: FINDINGS (see above)"
exit "$rc"
