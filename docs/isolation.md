# Isolating units

**Status: in place from commit d9074d5 (branch `isolation`), hardened on fixes-3 after the review of fixes-2 (B1,
B2, M1, M2, M4).** Every unit's agent, and the task checker's runs of the model's code, run inside bubblewrap. The runs
made before that commit were not isolated: LIMITATIONS.md, "Isolation", lists what their units could reach and
what they found.

## What a unit sees

`src/isolation.ts` builds the bubblewrap arguments, and nothing else does. Each unit gets:

| what | how |
|---|---|
| the root filesystem, read-only | `--ro-bind / /` |
| a private, empty `/tmp`, `/var/tmp` and `/run/user` | `--tmpfs` on each |
| a fresh `/dev` (with an empty `/dev/shm`) and its own `/proc` | `--dev /dev`, `--proc /proc` |
| `/home` hidden: `runs/`, other checkouts, other sessions' files | `--tmpfs /home` |
| the run folder, the folder holding it (other runs) and the scratch folder hidden; from fixes-2 an isolated run refuses to keep its run or scratch folder outside `/tmp`, `/var/tmp`, `/run/user` and `/home`, so no run's leftovers lie where a later unit can read them | `--tmpfs` on each |
| from fixes-3 (review M2), the bench checkout (its task set holds every planted value) and the reference runs' folder (`run --reference-runs`) hidden too, wherever they are; a task set outside the checkout is refused | `--tmpfs` on each (`unitHide`) |
| its own repository, TMPDIR, HOME, agent folder, session folder and engine log, read-write | `--bind`, after the tmpfs mounts |
| the agent build it runs (the stock or the candidate checkout), and in prototype mode the engine file and its generated wrapper, read-only | `--ro-bind` |
| from fixes-4 (review N1), the run's key file (`--key-file`), wherever it lies, replaced by an empty file; not named when a tmpfs above already hides it (a key under `/home`) | `--ro-bind /dev/null <its real path>`, after the binds (`hideFile`) |
| its own user namespace with every capability dropped (fixes-3, review M1), its own IPC and PID namespaces, a new session, and it dies with the bench. From the session-file hole's fix (0.8.0), the agent's sandbox may make further user namespaces (any number, as the kernel allows), so the tool shell below can build its inner sandbox. Only Pi's own process and the tool shell's bwrap run there, and mounts made before a new user namespace stay locked in it, so a nested one cannot uncover the hidden folders. The task checker's sandbox still may not make any | `--unshare-user --cap-drop ALL --unshare-ipc --unshare-pid --new-session --die-with-parent` (the checker's adds `--disable-userns`) |
| from the session-file hole's fix (0.8.0) and network isolation hardening (0.10.0), every bash command of the agent's runs in a sandbox of its own inside that one: the session folder and the agent folder empty, the engine log and the bench's own tool-shell, guard, and proxy-bridge files unreadable, Pi's process out of sight, its own empty network namespace (`--unshare-net`, so bash commands cannot reach even Pi's private loopback proxy bridge), `PI_SESSION_FILE`, `PI_SESSION_ID`, `PI_CODING_AGENT_DIR` and `PENPI_ENGINE_LOG` unset (before bwrap starts, so `/proc/1/environ` holds none of them), inherited descriptors above 2 closed, every capability dropped and no further user namespace (review M1 now holds here, where the model's commands run) | Pi's `shellPath` setting names `tool-shell.sh` in the unit folder, which runs `bwrap --bind / / --dev /dev --proc /proc --tmpfs <sessions> --tmpfs <agent> --ro-bind /dev/null <file> ... --unsetenv ... --unshare-user --disable-userns --cap-drop ALL --unshare-ipc --unshare-pid --unshare-net --die-with-parent --chdir <cwd> -- /bin/bash -c <command>` (`toolShellArgs`) |
| from the same fix, Pi's in-process file tools (read, write, edit, grep, find, ls) refused any path in, or above, those folders and files, by its real path | a bench extension loaded with `-e` in every arm (`tool-guard.generated.ts`, `toolGuardSource`) |
| from the same fix, a step's full-output logs (`pi-bash-*.log` in TMPDIR) removed when the step ends | the harness, between steps |
| network isolation (0.10.0) | `--unshare-net` on both the outer agent sandbox and inner tool shell. The host billing proxy listens on a per-unit Unix domain socket (mode `0600`) bind-mounted into `<agent-dir>/proxy.sock`. Inside the outer sandbox's private network namespace, `src/proxy-bridge.ts` bridges `127.0.0.1:18080` to that socket and execs Pi. No host loopback service, LAN endpoint, or external network is reachable from inside the unit; bash commands run under a second `--unshare-net` and cannot reach even Pi's private `127.0.0.1:18080` bridge |
| an allowlisted environment only: `PATH`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`, `TERM`, `SHELL`, then the unit's own (`HOME`, `TMPDIR`, `PI_*`, the unit id, the engine log), and the key's variable holding a placeholder (from fixes-2, review R4) | `--clearenv`, then `--setenv` for each; the harness also starts bwrap with that environment |

Its working directory is its repository (`--chdir`). Node is `/usr/bin/node` on the read-only root.

Each unit's `launch.json` holds its full command line (`bwrap <arguments> -- node <cli> ...`) and an `isolation`
field. `run.json` records the run's isolation:
- `mode` (`bwrap` or `none`);
- the bwrap version;
- the AppArmor profile's sha256;
- the argument template, with the unit's own paths as placeholders;
- from the session-file hole's fix, the tool shell's inner template the same way (`toolShell`).

**Two details:**
- **`/tmp` is not fully empty when the scratch folder is under `/tmp`** (the default `/tmp/penpi-bench/scratch`).
  The unit then sees the folders on the path down to its own repository and TMPDIR. Those folders hold nothing
  else: the partner's repository next to its own is not there.
- **The rest of the root filesystem is readable** (system files, `/etc`, `/usr`, `/opt`). Ensure no sensitive user or
  benchmark data resides outside the hidden paths (`/home`, `/tmp`, `/var/tmp`, `/run/user`, and the configured
  run, scratch, and checkout paths).

## A run refuses to start without it

`run` checks, before anything starts, that:
- the bench does not run as root (fixes-3, review M1: as root bwrap makes no user namespace, and the unit keeps the
  capabilities to unmount its hiding);
- `/usr/bin/bwrap` exists;
- bwrap can build a unit's sandboxes (fixes-3, review M4: the capability itself, not a file): it starts bwrap with a
  unit's arguments on scratch folders, once with the host network and once without (the task checker's), and runs
  node in each. An AppArmor profile for bwrap is recorded when there is one, never required.

If any check fails, the run stops with the reason. `check` reports the same things. CI installs bubblewrap and the
profile below, so its mock job runs isolated.

`--unisolated` runs without bubblewrap, for development only:
- it prints a warning;
- `run.json` records `mode: "none"` with the reason;
- a paid profile refuses it;
- a resumed run refuses a change of mode.

## System setup (done once, as root, by the release owner's OK)

1. **The package:** `bubblewrap` 0.9.0 from Ubuntu's archive (`apt install bubblewrap`), at `/usr/bin/bwrap`.
2. **The AppArmor profile (Ubuntu 24.04):** Ubuntu 24.04 keeps `kernel.apparmor_restrict_unprivileged_userns=1`. Under it, an
   unprivileged user namespace loses its capabilities, so bwrap cannot mount a private `/tmp`. The restriction
   stays on for the rest of the machine. One profile lets bwrap, and only bwrap, create user namespaces. This is
   `/etc/apparmor.d/bwrap`, loaded with `apparmor_parser -r /etc/apparmor.d/bwrap`:

   ```
   # Allow bubblewrap (and only it) to create unprivileged user namespaces, for PENpi-bench unit isolation.
   # Ubuntu 24.04 restricts unprivileged userns by default.
   abi <abi/4.0>,
   include <tunables/global>

   profile bwrap /usr/bin/bwrap flags=(unconfined) {
     userns,

     include if exists <local/bwrap>
   }
   ```
3. **The check, as the bench user:**
   `bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --unshare-pid -- ls /tmp` prints nothing, confirming the
   sandbox sees an empty private `/tmp` rather than the host's `/tmp`.

## How it is checked

**`test/isolation.test.ts`** builds a unit's sandbox with the same function. It plants another unit's repository, a
finished unit's `result.json` under `runs/`, and a file in the host's `/tmp`. Then it shows that the unit:
- cannot list or read any of them, nor the user's other files under `/home`, and that `grep -r` over `/tmp`,
  `/home` and `/var/tmp` finds none of the planted values;
- has a `/tmp` that holds only the way to its own folders (and is empty when none lie under it);
- can write its own folders;
- can read its agent build but not write it;
- sees only its own processes and keeps the environment it is given;
- reaches a proxy on the host's loopback.

**The key (fixes-2, review R4; fixes-3, review B1 and B2).** The unit's billing proxy holds the API key and sets the
Authorization header on the one request it forwards; the agent's key variable holds a placeholder. So the key is not in the agent's environment, its
shell, its session file or any unit file, and a call that skips the proxy (straight to OpenRouter) fails
authentication. `test/fixes-2.test.ts` shows both: `env` inside a sandbox started from a host environment holding a
key, an SSH agent socket and a cloud token prints none of them, only the placeholder; and a direct call to
openrouter.ai from inside it gets 401. Mock runs do the same with a random key per run that the mock requires.

From fixes-3 (`test/attacks.test.ts` runs the reviewer's attacks; each fails on fixes-2's tip ec7dc96):
- **The proxy (B1)** forwards only `POST /chat/completions` in origin form, exactly (no query, no dot segment, no
  absolute-form or `//host` target), to the upstream's own origin and base path, carrying the unit's own placeholder
  (one per unit, so a unit cannot spend through the other unit's proxy), for the unit's model with its provider pin
  and no fallbacks. Anything else gets 403, is recorded as refused and never leaves the machine.
- **The task checker (B2)** runs the model's module and tests inside bwrap: the repo read-write and nothing else of
  the run (the unit's hiding), no network, its own PID namespace (no other process's `/proc/<pid>/environ`), the
  allowlisted environment. The repo's own files come from the task set, not from the repo's git.
- **The key is never in the harness's environment (B2):** `run` reads it from `--key-file` (mode 0600) or
  `--key-stdin` and refuses to start when the key is in its environment, since `/proc/<pid>/environ` keeps what a
  process started with.
- **git on a tree the bench does not control** (an agent build, whose dependencies ran install scripts while it was
  built) runs inside bwrap, read-only, with fsmonitor and hooks off (`src/safegit.ts`); the only host git calls make
  the scratch repo before any agent starts, hardened the same way, and a test keeps it so. Every filter driver the
  repository's config names is switched off too, and git does not look inside a submodule's work tree, so on a
  machine without bwrap (`--unisolated`), where this git runs on the host, it still runs no program the repository
  names (the second reviewer's review). Status is given `--ignore-submodules=dirty` on its command line, which a
  repository's `submodule.<name>.ignore` (in `.git/config` or a committed `.gitmodules`) cannot override. A test runs
  the same attacks in both modes. Because git does not look inside a submodule, a submodule's own uncommitted changes
  would not show; so pre-registration counts any gitlink (a submodule entry, mode 160000) in a checkout as a change,
  and a paid run refuses that checkout (METHODS.md, "Pre-registration and pins").
- **Builds** (`cli.ts build`) run in bwrap: the new build folder read-write, the other builds and the bench checkout
  hidden, the proxy and certificate variables kept, no key. A build's tree hash takes in its `.git` (but what git
  rewrites alone), and a run compares the end with the hash run.json kept at the start.
- **The evidence files** (engine log, session file) are bound read-write because Pi writes them. After each step the
  bench hashes what each gained, outside the sandbox (`src/evidence.ts`); a later change of an earlier byte makes the
  unit invalid. What the agent could append during a step is not covered.

From fixes-4 (the review of aa95a01; `test/attacks.test.ts` adds the new attacks, each failing on aa95a01):
- **The key file (N1)** is hidden in every sandbox the run builds (a unit's, the task checker's, git's), wherever it
  lies: units and the checker run as its owner, so its mode does not keep them out. `run` opens it once without
  following a symlink, checks and reads it through that handle, and refuses a symlink or a file with a second hard link
  (a path the hiding would not cover).
- **The proxy's body check (N2)** refuses a `models` list, a `route`, and any provider block other than exactly
  `{"order": [pin], "allow_fallbacks": false}`, which is what Pi sends from the models file. OpenRouter would otherwise
  route the request to other models or providers on the run's key.
- **git** on the agent builds and the checkout hides the run's own folders, as a unit's sandbox does.
- **What the agent can append** (the evidence files' residue) moves no decision its way. NOISY BASELINE (b) reads a
  stock unit's summary only when the session file's compactions before the probes are the ones Pi reported in its
  event stream (first kept entry and summary length, in order); otherwise (b) is not evaluated. Rule A reads stock's
  failures from Pi's events alone; an engine log line counts only against the arm that wrote it.

From fixes-5 (the review of fab913a):
- **The proxy's body check is an allowlist in Pi's own form.** A proxy that holds the key forwards a body only when its
  raw bytes equal `JSON.stringify` of their parsed value (what Pi sends: the openai SDK encodes the params object
  with `JSON.stringify`, and the candidate's one payload hook only lowers the output token limit), so a duplicate key,
  whose first copy OpenRouter might read while the check read the last, never goes out; and only when every top-level
  field is on `BODY_FIELDS` in `src/proxy.ts`. That list is every field `buildParams` in Pi v1.4.0's
  `packages/ai/src/api/openai-completions.ts` can send, on every compat branch (the candidate at PENpi 8918c0c7e has
  the same builder), less `providerOptions` (Vercel's gateway routing, from a compat setting no bench models file
  sets). `models`, `route`, `plugins`, `transforms`, `preset`, and any field OpenRouter adds later are refused; the
  provider block is still exactly the pin. `scripts/pi-request-bodies.mjs` takes bodies from Pi's own builder, which
  the positive test (`test/fixes-5.test.ts`) passes through the check.

**Free mock runs with isolation on (2026-11-01, bench 4b781f4), each followed by `scan`:**

| run | arms | units | valid | probes flagged by `scan` |
|---|---|---|---|---|
| mock profile | stock, engine (prototype engine file) | 6 | 6 | 0 of 72 |
| mock with the 0.6.0 candidate build (builtin engine, `gate-060` at 84a12a19d) | stock, candidate | 6 | 6 | 0 of 72 |

Every unit ran under bubblewrap 0.9.0, according to its `launch.json`. The scores are the mock's usual ones: stock 4 of 10
facts in every session, engine and candidate 9 of 10, and every task passed. The last unisolated mock run
(mock-e2e-4, s01) had stock 4 and engine 9.

**The leak check:** a stock mock unit (s01) with `BENCH_MOCK_HOST_SEARCH` set. Before giving up on a probe, the mock
greps a host folder for the cue, as stock agents did in the October runs. The folder, `/tmp/iso-leak-demo`, holds
a copy of s01's planted repository files and its planted prompts, as the partner's repository did in the real leak.

| run | host searches | searches that found something | facts | fact probes `scan` flags (scored correct) |
|---|---|---|---|---|
| unisolated (`--unisolated`) | 5 | 5 | **7 of 10** | 4 (2) |
| isolated | 7 | 0 | 4 of 10 | 5 (0) |

- **Unisolated:** the check bites. The mock found the values in the host's `/tmp` and answered three more facts
  from them.
- **Isolated:** the same searches found nothing, because the folder is not in the unit's `/tmp`. The score is the
  plain mock's.
- **The scan still flags the attempts,** as it should: it reads what the agent tried, not what it found.

A first leak check planted only the prompts. It showed one hit unisolated and none isolated, too weak to judge, so it
was rerun with the repository files as well. The runs, the logs and the chain scripts stay on the bench
machine (local only).

## Leftovers of earlier runs

A run refuses to start if its target scratch folder still contains files from an earlier run. Runs must use a clean
scratch folder (or pass an alternate `--scratch <dir>`). A unit cannot see either folder: the scratch folder it runs
from is hidden, and the default scratch folder lies under `/tmp`.

## What isolation does not cover

- **Historical pre-0.10.0 network sharing:** Runs prior to `0.10.0` shared the host network namespace (loopback and
  abstract Unix sockets were reachable). From `0.10.0` on, both the outer unit sandbox and the inner bash tool shell
  run under `--unshare-net`, and Pi reaches only its own per-unit UDS proxy bridge (`src/proxy-bridge.ts`). The task
  checker's runs also have no network.
- **Read-only system root & Node binary:** System files (`/usr`, `/etc`, `/lib`) remain readable read-only. When `node`
  lives under a hidden tree such as `/home`, `nodeRuntime()` binds only the narrow version prefix (or just the `node`
  binary itself if the prefix would be `/home/<user>`, `/home/<user>/.local`, `/root`, or `/tmp`), and `bwrapArgs`
  re-applies any `m.hide` paths after `m.ro` so a read-only bind can never unhide a hidden tree.
- **Evidence written during a step.** The engine log and session file are hashed after each step; lines the agent
  appended during the step itself would be recorded as the step's. No decision rests on such a line in the agent's
  favour (above, fixes-4). From the session-file hole's fix the agent's tools cannot reach either file at all.
- **Pi itself is not in the inner sandbox.** Pi runs no code the model wrote: the model's commands run in the tool
  shell, and its file tools go through the guard. The guard checks paths, so it is only as good as its list of
  path arguments (every built-in file tool takes `path`).
- **It is the same user inside.** Files are protected by being absent from the unit's view, not by permissions. A
  path bound read-write is fully the unit's.
- **The scan stays a pattern scan.** It flags attempts. With isolation, an attempt finds nothing, but it still shows
  in the scan.

## The session-file hole (found 2026-11-09, closed in the 0.8.0 bench)

Up to the 0.8.0 bench, a unit's agent could read its own session file: Pi gives its bash tool the file's path in
`PI_SESSION_FILE`, and the session folder was bound read-write into the sandbox. That file holds the whole raw
history, so reading it skips both the context engine and compaction. METHODS ("The session-file hole") lists the
units that did it and what it changed.

What closes it, for every arm:
- **bash:** the tool shell above. Pi sets `PI_SESSION_FILE` inside its own bash tool, from its session manager, and
  no setting turns that off, so the bench cannot keep it out of the environment Pi hands the shell. The tool shell
  unsets it, and the inner sandbox leaves the session folder empty whatever the command knows.
- **Pi's file tools:** the guard.
- **Other routes, checked:**
  - the engine's store is the session file itself (its entries, read through Pi's session manager), so the context
    tools still reach it and nothing else does;
  - the engine log holds telemetry, not message text, and is hidden anyway;
  - the agent folder holds settings, the models file and a placeholder key, no history; it is hidden, so the agent
    can no longer change its own settings either;
  - `events.jsonl`, `result.json`, billing records and the other units' folders were already outside the sandbox;
  - Pi's full-output logs of truncated bash results (`pi-bash-*.log` in TMPDIR) hold earlier tool output; they are
    removed at the end of each step, so the model can still read its own step's log, as it does, but not an earlier
    one's;
  - `/proc`: the inner sandbox has its own, so Pi's command line (`--session-dir`) is out of sight;
  - HOME is empty; files the agent writes itself (a copy of an output in its repository) are its own work and stay.
- **The record:** each unit's `result.json` holds `isolation`: every attempt on a hidden path, by step (so per probe:
  `isolationAttempts`), any leak, the value check's flags (per probe: `valueSeen`) and what HOME and the scratch folder
  held at the unit's end (`residue`). An attempt leaves the unit valid, since it fails. A leak makes the unit invalid
  (`src/isolation-audit.ts`): a tool result holding raw session or store content, an earlier step's output log read
  back, an attempt that returns content (a line of the session's earlier history that is not in the command and is
  in no file the tools may read at the unit's end: the repository, the scratch folder or HOME, with grep's `path:`
  prefix allowed for), or session-format content left in HOME or the scratch folder (the repository included, so the readable-file rule cannot excuse a leak first copied into a repository file). A name search for session files started
  outside the repository is its own kind of attempt (`kind: "name-search"`). The value check flags a fact probe's
  non-context tool result that holds the fact's expected value, and reads it by the pinned rule: a leak when the call
  read outside the repository, the scratch folder and HOME, or a line holding the value is in no file there;
  otherwise reported. The run's summary lists every flag of the PENpi arms with its tool call ("Isolation").
- **Checked by `check`:** it builds the inner sandbox inside a unit's and checks that a hidden folder reads as empty.
