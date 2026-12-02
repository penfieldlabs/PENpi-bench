#!/usr/bin/env bash
# Free mock mode: starts the local mock model (mock/server.ts) on a free port, runs the mock profile
# (configs/profiles/mock.json) through the agent's RPC mode, writes the summary, stops the mock.
# Nothing is billed and no real key is needed: a random BENCH_MOCK_KEY is drawn per run, the mock requires it, and the
# unit's proxy adds it while the agent sees a placeholder, as with the real key (review R4). As with the real key, the
# harness gets it in a 0600 file (--key-file), never in its environment (review B2); only the mock's own process has
# it as a variable.
#
#   scripts/mock.sh --pi <agent checkout> [--engine <engine file>] [--run runs/<name>] [other run flags]
#
# Without --engine, pass --arms stock (the engine arm needs the engine file).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
run="$here/runs/mock-$(date -u +%Y%m%dT%H%M%S)"
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do [ "${args[$i]}" = "--run" ] && run="${args[$((i + 1))]}"; done
mkdir -p "$run"
port_file="$run/mock-url.txt"
rm -f "$port_file"
key_dir="$(mktemp -d)"
key_file="$key_dir/mock-key"
(umask 077 && node -e 'process.stdout.write("mock-" + require("node:crypto").randomBytes(16).toString("hex"))' > "$key_file")
# BENCH_MOCK_RUN_DIR: the run folder, for BENCH_MOCK_PEEK=1 (the session-file hole), where the mock tries to read each unit's hidden paths.
BENCH_MOCK_RUN_DIR="$run" BENCH_MOCK_KEY="$(cat "$key_file")" node "$here/mock/server.ts" --port 0 --log "$run/mock-requests.jsonl" --port-file "$port_file" > "$run/mock-stdout.log" 2>&1 &
mock_pid=$!
trap 'kill "$mock_pid" 2>/dev/null || true; rm -rf "$key_dir"' EXIT
for _ in $(seq 1 50); do [ -s "$port_file" ] && break; sleep 0.1; done
[ -s "$port_file" ] || { echo "mock model did not start (see $run/mock-stdout.log)"; exit 1; }
export BENCH_MOCK_BASE_URL="$(cat "$port_file")"
echo "mock model at $BENCH_MOCK_BASE_URL (pid $mock_pid)"
has_run=0
for a in "$@"; do [ "$a" = "--run" ] && has_run=1; done
extra=()
[ "$has_run" = 0 ] && extra=(--run "$run")
# ${extra[@]+...}: an empty array under set -u is an error on bash before 4.4.
node "$here/src/cli.ts" run --profile "$here/configs/profiles/mock.json" --key-file "$key_file" ${extra[@]+"${extra[@]}"} "$@"
