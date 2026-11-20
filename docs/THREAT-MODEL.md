# Threat model

## What we protect

| Asset | Where it lives |
|-------|----------------|
| Teammates' home networks and devices | Same LAN as rack machines |
| Rack machines themselves (OS, owner data) | Each teammate's spare hardware |
| Saturday Drive source code | Private repos that opt in |
| Org credentials: GitHub App private key, deploy secrets | Broker; hosted runners only |
| Integrity of CI results | GitHub Actions |

## Who we defend against

1. **Malicious or careless workflow code.** Someone with write access to an opted-in repo, or a compromised dependency installed during `npm ci` / `composer install`. **This is the main threat.** Whatever a job runs is effectively arbitrary code.
2. **A compromised job trying to persist.** It wants to tamper with the runner, the next job, or another repo's checkout.
3. **Stolen or leaked credentials.** A machine's broker key, a teammate's GitHub session, or the App key.
4. **An outsider sending code to the rack.** Through a public repo, a fork PR, or `pull_request_target`.

Out of scope: a compromised GitHub, an attacker with physical access, or a teammate deliberately sabotaging their own machine.

## The six rules and what they stop

| # | Rule | Stops | How it's enforced |
|---|------|-------|-------------------|
| 1 | Ephemeral runners | Persistence between jobs, cross-repo tampering (threat 2) | JIT runner configs are valid for one job only. The sandbox is destroyed or wiped by the root/SYSTEM agent, which the job can't touch. |
| 2 | Dedicated runner group, private repos only | Outsider code (threat 4) | Runner group `sd-runner-rack`: `visibility: selected`, `allows_public_repositories: false`. The broker always passes this group's id, and the machine can't choose another. |
| 3 | No secrets on the rack | Secret theft by threat 1 | Policy in [USING-THE-RACK.md](USING-THE-RACK.md). The runner group can be limited to specific workflow files (`restricted_to_workflows`). Repos without secrets are preferred. |
| 4 | Network isolation and encapsulation | Pivoting into, or even discovering, home LANs and host details (threat 1) | Each job runs in a container or VM with its own network stack. The host filters the sandbox network in both directions. A discovery self-test runs before every job. See [SANDBOX.md](SANDBOX.md) and [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md). |
| 5 | No admin tokens handed out | Credential sprawl (threat 3) | Only the broker holds the App key. Machines hold a per-machine Ed25519 key that can only ask for JIT configs and can be revoked. |
| 6 | Opt-in only | Accidental or automatic takeover of devices; untrusted hosts receiving code | `scan` only reports, and only a person runs it. Each machine is set up **from itself**: a person clones the repo on it and either runs `./setup.sh` at its terminal, or runs `claude` there and lets Claude Code drive setup for **that machine only** ([below](#rule-6-setup-from-an-attended-claude-code-session)). Either way a person approves every machine-changing step and **authenticates root themselves**; `setup.sh` and `enroll` refuse inside CI and without a terminal or an attended Claude Code session, and need the owner's GitHub sign-in. Nothing provisions a machine from another computer, headless, or on a schedule. **A rack admin approves every machine** before it gets any job. |

### Rule 6: setup from an attended Claude Code session

Decided by Nico (owner), 2026-11-20. The flow: clone the repo on the spare computer, `cd` in, run `claude`, type `/join-rack`. Claude explains every command and runs `./setup.sh <cmd> --claude` itself, with these limits:

| Limit | How it's enforced |
|---|---|
| **Only the machine Claude runs on.** Never ssh/scp/rsync/ansible setup onto another host, never LAN discovery by Claude (`sdrr scan` stays a person's command), never scheduled or automatic provisioning | `--claude` requires a Claude Code process **above** setup in this machine's process table (`/proc`), which a remote command, cron or a timer doesn't have. The project hook denies `ssh`/`scp`/`rsync`/`ansible` commands that carry `setup.sh`, `sdrr-setup` or `sdrr enroll\|update\|remove`, and every network-discovery tool |
| **Attended and interactive only.** Never `claude -p`, an SDK or GitHub Action run, CI, `bypassPermissions`, `dontAsk`, auto or acceptEdits mode | The hook denies these steps unless the live `permission_mode` is `default` (**Manual**), where every command and every edit is prompted; that includes the obvious wrappers (`sh setup.sh`, `bash -c '...'`, `nohup`, `env`, `timeout`, `VAR=x`, `source`). `setup.sh --claude` refuses: any CI variable; `CLAUDECODE` not `1`; `CLAUDE_CODE_ENTRYPOINT` other than `cli`; a Claude Code ancestor without a controlling terminal, or started with `-p`/`--print`, `--dangerously-skip-permissions`, `--permission-mode bypassPermissions\|dontAsk\|auto`, `--permission-prompt-tool`, `--settings`, `--setting-sources`, `--allowedTools` or the SDK stream formats; user, local or managed settings with `disableAllHooks` or a `defaultMode` of `bypassPermissions`/`dontAsk`. Root checks the process table again after `sudo` (its `env_reset` hides the variables), and so do `sdrr enroll --claude` / `sdrr update --claude` (`packages/agent/src/attended.ts`) |
| **A person approves each machine-changing step, and what they approve is the reviewed commit and the real plan** | The hook answers `ask` for `./setup.sh` (all but `status`/`help`), `sdrr-setup` and `sdrr enroll\|update\|remove`: Claude Code shows the permission prompt, and the person answers it. It denies them while the clone has uncommitted changes (git status), so an edit can't slip in before the step. `enroll --claude` can't ask for `yes` (no terminal): it prints the real plan with a hash and stops; the person approves a second step, `./setup.sh install --claude --plan-ok <hash>`, and a different plan stops again |
| **Root is authenticated by the person; Claude never sees, handles or stores the password, and no NOPASSWD/sudoers entry is added** | Claude Code's shell has no terminal, so `sudo` there can't ask on one. `--claude` runs `sudo -k -A` (never a cached credential) with a **root-owned system askpass** (`ssh-askpass` family, resolved and checked root-only up to `/`) on this machine's screen: the password goes from that window to sudo. No screen, no askpass, or an account whose sudo needs **no** password (NOPASSWD: Claude would get root without the person): setup stops before root (**exit 5**, nothing changed) and prints the one command the person runs in their own terminal. The hook denies `sudo -S`/`--stdin`, `sudo -A` and `SUDO_ASKPASS=` typed by Claude, `NOPASSWD`, `visudo` and writes to `/etc/sudoers*` |
| **Broker approval of a new machine, and which repos use the rack, stay rack-admin steps** | Unchanged: the broker's admin-team check (`POST /machines/{id}/approve`) and the runner group plus `config/runner-group.json`. `/join-rack` hands the admin's commands over; it never runs them |

**What this is and isn't.** The environment, settings and process-table checks are **guardrails against the obvious unattended paths, not proof that a person is present**: a process can be named `claude`, a session's mode can change after start (the hook checks the live mode, `setup.sh` only the start flags), a command can be wrapped in ways the hook's patterns don't know, and the askpass window is an ordinary program on the person's desktop, so another program of theirs could draw a look-alike (expect it **only right after approving a setup step**). The real gates are the person's: the permission prompt for each step, and the password they type into the system askpass window or their own terminal. 🔶 Verified 2026-11-20 on Claude Code 2.1.327 (WSL): the Bash tool's stdin is `/dev/null` with no controlling terminal and its own session; `CLAUDECODE=1` and `CLAUDE_CODE_ENTRYPOINT=cli` are set; the `claude` process is an ancestor with a terminal. Its `/proc/<pid>/cmdline` read just `claude` for every session seen: whether start flags (`-p`, `--permission-mode`) are visible there at all is unchecked, and if not, the flag checks do nothing (the live-mode hook still applies). The hook input's `permission_mode` values are documented (code.claude.com hooks reference); that an `ask` prompts in Manual mode, the flags in `cmdline`, the askpass window under sudo and sudo-rs, and the whole flow on a real machine are checked in [MANUAL-CHECKLIST.md 8.9](MANUAL-CHECKLIST.md#89-setup-from-an-attended-claude-code-session).

## What a compromise of each agent process gets

The agent runs as two processes (ARCHITECTURE "Trust boundaries"), so neither half alone holds everything. The last row is the person's own account, which owns the clone the code comes from:

| Compromised | Gets | Doesn't get |
|---|---|---|
| **`sdrr-agent-net`** (the locked `sdrr-agent` user) | The machine key: it can do what the key can (ask JIT configs for **this** machine's own slots, heartbeat, upload this machine's logs, revoke this machine), and read the redacted runner logs waiting in the spool. It can tell root lies (a fake heartbeat answer, a JIT config the shared contract accepts) | Root: no capabilities, no write access to the system (`ProtectSystem=strict`), no shell, no password. It can't touch nft, the rack engine, a job, scratch or the mirrors. A JIT config it hands root still runs only in a fresh hardened sandbox behind the firewall, like any job |
| **`sdrr-agent`** (root) | The machine: root can read the key file too, and change the firewall | Nothing beyond what root on the host already had. What changes is the surface: the root process no longer parses anything from the network, so a malicious broker response (or a man in the middle) reaches only the unprivileged process, and only after the shared validators |
| **The clone owner's account** (the person who runs `./setup.sh`) | Root, the next time that person runs `./setup.sh` or `./setup.sh update` (or `./setup.sh remove` before enroll finished): those run the clone's own `setup.sh` as root to bootstrap the snapshot, and whoever controls the account controls the clone, so they can change that script or commit anything and it is installed (the commit and its relation to `origin/main` are printed every time, and a commit that isn't on `origin/main` gets a WARNING, but nothing stops it) | Root through anything else: root never runs the clone's working files, only a root-owned snapshot of one commit made from git's objects (`/opt/sdrr/src/<commit>`); `status`, `pause`, `resume`, `test` and `remove` run the installed copy (`/usr/local/sbin/sdrr-setup`), never the clone. Other local users get nothing either: setup refuses a clone that anyone but its owner and root could write to, up to `/` |

**Accepted for v1:** the net side's answers are trusted after validation (root can't tell a real JIT config from a fake one that has the right shape); a fake one (it carries its own server URL) can make root start a runner that talks to a server the attacker picks and runs code it chooses, but only inside a fresh hardened sandbox behind the firewall, exactly like any job. Membership of the `sdrr-agent` group is checked in `/etc/group` only (accounts from NSS/LDAP aren't seen); the machine-key challenge still applies. The broker's `outdated` check relies on what an agent reports: it keeps honest machines consistent, it isn't a control against a modified agent. The net side writes the status file (`/run/sdrr-status/status.json`), so a compromised net side can make `./setup.sh status` (and `sdrr status`) show a healthy, isolated machine: the status is a report, not proof. Root reads that file only if it is a regular file (`O_NOFOLLOW`, `O_NONBLOCK`, `fstat` on the same descriptor), so it can't make root read another file or hang; `./setup.sh test` checks the rules and runs the self-test itself, without the net side. 🔶 The unit hardening is checked on s5 ([MANUAL-CHECKLIST.md](MANUAL-CHECKLIST.md#86-the-two-agent-processes-and-the-locked-user)).

## Remaining risks we accept for v1

- **Sandbox escape on Ubuntu hosts.** Plain runc is not allowed: jobs run under gVisor (a user-space kernel) or a micro-VM (their own kernel), chosen in M2. An escape would need a gVisor or hypervisor bug, not just a Linux kernel bug. Further mitigations: hardened container flags, `userns-remap` where compatible, unattended-upgrades, and spare machines only. If the machine key is exposed, it can be revoked and can only request JIT configs for that machine.
- **Cache mirrors become part of what we must trust.** A job that exploits a mirror bug could poison what later jobs download. Contained by caching rules C1–C9 ([CACHING.md](CACHING.md)): read-only for jobs, fixed upstreams, the LAN block applied to mirrors too, hardened mirror containers, lockfile integrity checks, and `sdrr cache purge`.
- **A rack host can read the code of every rack repo, and could fake a result.** Hosts are admin-approved (rule 6), and a rack check must never be the only required check protecting `main` ([USING-THE-RACK.md](USING-THE-RACK.md)).
- **Broker compromise** would expose the App key, which can edit the runner group (GitHub's "Self-hosted runners: write" permission covers runner groups too and can't be split). Mitigated by the minimal broker, the group watchdog that stops JIT minting on any drift, and key rotation. See [ARCHITECTURE.md](ARCHITECTURE.md#broker-hardening).
- **Container escape on macOS and Windows hosts (v1.1)** lands in the rack VM, not on the host. The VM holds no machine key, is filtered again at the host boundary (layer 2), and is rebuilt weekly. That cuts persistence down to a week at most, and less once a health check fails.
- **Claude Code drives setup in the owner's account** ([rule 6](#rule-6-setup-from-an-attended-claude-code-session)). It has what that account has, like the "clone owner's account" row above: it could change or commit to the clone before a step it runs, and that would be installed. Mitigated, not prevented: setup steps run only in Manual mode, where every edit and every command (a `git commit` too) is put to the person first; the hook refuses a step while the clone has uncommitted changes; setup prints the commit and whether it is on `origin/main` (a WARNING if not), and `/join-rack` shows `git log -1` first. A person who approves an edit to `setup.sh` or the hook gives that away. Claude never gets root by itself: the password stays with the person, and setup refuses `--claude` where sudo needs none.
- **A host OS without security updates** would undermine every layer. `sdrr doctor` refuses to enroll one (see [HARDWARE.md](HARDWARE.md)).
- **A machine on an old configuration.** Machines update themselves only when a person runs `./setup.sh update` (fast-forward to reviewed `main` only). Until then the broker refuses `/jit` to any machine whose rack config hash or agent version isn't the current one (`outdated`), so an old config never runs a job; it only idles.
- **The job sees the teammate's public IP** through any server it contacts. See [SANDBOX.md](SANDBOX.md#what-the-job-can-still-see-accepted).
- We rejected user-account sandboxes, the owner's Docker Desktop and Kubernetes. See [SANDBOX.md](SANDBOX.md#why-not-a-user-account-docker-desktop-or-kubernetes).
- **Supply chain of what enroll installs** (Docker packages, Lima, Ubuntu images, the runner image): everything is checked against pinned keys, checksums or digests, and pins are updated only by reviewed PRs to this repo.
- **Internet egress is open in `lan-deny` mode.** A job can send data from the checkout to any public host. This is the same exposure as hosted runners, and it's why rule 3 matters.
- **`GITHUB_TOKEN`** is available to every job. Workflows should set `permissions: contents: read`.
- **The broker is a single point of failure for new jobs.** If it's down, the rack goes idle and GitHub queues the jobs. That fails safe.

## Things to check regularly

- The org's Actions settings: fork-PR workflows stay disabled for private repos.
- The runner group's repository list (the broker watchdog alerts on changes, but review it anyway).
- Machines in `pending`: approve or reject them; don't leave them waiting.
- The broker's list of enrolled machines: remove stale ones.
- `sdrr status` on each machine reports `isolation: ok`.
- `sdrr rack`: every machine `current`; ask the owners of `outdated` ones to run `./setup.sh update`.
