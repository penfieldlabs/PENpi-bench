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
keys='sk-or-v1-[0-9a-f]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|\bsk-[A-Za-z0-9_-]{32,}|\bgh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bhf_[A-Za-z0-9]{20,}\b|\bgsk_[A-Za-z0-9]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\bnvapi-[A-Za-z0-9_-]{20,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+[A-Za-z0-9._~+/=-]{20,}|https?://[^ /:@"]+:[^ /@"]{12,}@'
# Binary files are searched too (-a: a file with a NUL byte is not skipped). runs/ is left out of this repository only;
# a target given explicitly is searched whole, its runs/ included.
for t in "${targets[@]}"; do
	skip=()
	[ "$t" = "$here" ] && skip=(--exclude-dir=runs)
	# ${skip[@]+...}: an empty array under set -u is an error on bash before 4.4.
	if grep -rnaE --exclude-dir=node_modules --exclude-dir=.git ${skip[@]+"${skip[@]}"} -- "$keys" "$t"; then echo "key-shaped string in $t"; rc=1; fi
	if grep -rnaE --exclude-dir=node_modules --exclude-dir=.git ${skip[@]+"${skip[@]}"} --exclude=secrets-scan.sh -- '/home/[A-Za-z0-9_-]|/Users/[A-Za-z0-9_-]' "$t"; then echo "absolute home path in $t"; rc=1; fi
	if grep -rnaoE --exclude-dir=node_modules --exclude-dir=.git ${skip[@]+"${skip[@]}"} --exclude=package-lock.json -- '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$t" | grep -vE ':(fixture@e4\.invalid|[A-Za-z0-9._%+-]+@users\.noreply\.github\.com|[A-Za-z0-9._%+-]+@example\.invalid)$'; then echo "email address in $t"; rc=1; fi
done
[ "$rc" = 0 ] && echo "secrets scan: clean" || echo "secrets scan: FINDINGS (see above)"
exit "$rc"
