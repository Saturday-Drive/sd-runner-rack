# Adding a machine to the rack

> **Built, not yet run on a real machine.** Every command below is implemented and tested against fakes (no real install, nft or Docker yet; see [MANUAL-CHECKLIST.md](MANUAL-CHECKLIST.md)). Setup also needs `config/rack.json` published, which a rack admin does once the broker is deployed (`rack_config_version` above 0; the image digests are already pinned): until then setup runs its checks and stops before `sudo`, changing nothing (see [before the rack is published](#what-happens-before-the-rack-is-published)).

**You set up each machine from that machine.** Clone the repo on it, then either run `claude` there and type `/join-rack` (Claude Code guides you and runs each step once you approve it), or run `./setup.sh` in a terminal there yourself. Nothing is ever set up from another computer, headless or on a schedule, and no command provisions a machine you aren't sitting at ([THREAT-MODEL rule 6](THREAT-MODEL.md#rule-6-setup-from-an-attended-claude-code-session)). All machines join one rack, in one org, with one rack configuration.

## Before you start

**v1 accepts Ubuntu 24.04 / 26.04 LTS on x86_64 only.** macOS and Windows hosts come in v1.1. Old Macs and PCs can join now by installing Ubuntu; see [HARDWARE.md](HARDWARE.md).

**Use a spare machine, never your daily laptop.** Jobs run code from many repos. Even with isolation in place, the machine should hold nothing you'd mind losing.

You need only:
- `sudo` on the machine;
- `git`, and read access to this repo;
- a GitHub account in the `Saturday-Drive` org.

**Setup installs everything else**, Node.js included. **Node needs TypeScript support:** the code is TypeScript run directly by Node 22.18+, so it needs an upstream Node build (nodejs.org's, or the pinned one setup installs). **Ubuntu's own `nodejs` package doesn't qualify**: on 26.04 it is 22.22.1 built without TypeScript support (`node -p process.features.typescript` prints `false`, issue #20), and Ubuntu ships `npm` separately, so there is no `npm` either. Setup skips such a Node and installs the pinned one; you don't need to remove Ubuntu's. `./setup.sh node` installs just that pinned Node (any time, before the rack is published too); `./setup.sh remove` undoes it. Don't install Docker for the rack yourself: if Docker is already installed, the rack leaves it alone and runs its own separate engine.

**Strongly recommended:**
- **Wired Ethernet.** Wi-Fi drops make jobs fail with "runner lost communication", and `doctor` warns about it.
- **Your router's guest network**, or a VLAN if your router supports one. See [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md).

## Set it up

### With Claude Code (the usual way)

On the machine itself, in a terminal, with [Claude Code](https://code.claude.com) installed and signed in:

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git
cd sd-runner-rack
claude
```

A fresh session there tells you about `/join-rack`. **First, on a machine without a Node that can run TypeScript** (none, or only Ubuntu's `nodejs`): the session says so, because the project's safety guard (a Claude Code hook) needs one; until then the guard runs as a small bash fallback that refuses every setup, `sudo`, `ssh` and scan command and asks before anything else. Run `./setup.sh node` yourself in a terminal there (Claude can't, by design), then restart `claude`. Then type `/join-rack`. Claude:

1. **looks at the machine, read-only** (OS, CPU, RAM, disk, SSD, wired or Wi-Fi, against [HARDWARE.md](HARDWARE.md)), the clone (`main`, no local changes) and `./setup.sh status` (is the rack published yet?);
2. **explains the plan**: the steps below, what gets installed, how `./setup.sh remove` undoes it, and how root will be authenticated on this machine; it goes ahead only when you say so;
3. **runs `./setup.sh install --claude`** once you approve it at Claude Code's permission prompt. Right after that, **you type your password into the system's password window (askpass)** on this machine's screen; expect that window only right after approving a setup step. Claude never sees the password and never asks for it in the chat. With no desktop (or no askpass helper such as `ssh-askpass-gnome`, which you install yourself and `./setup.sh remove` leaves alone), or if your account runs sudo **without** a password, setup stops before root (exit 5, nothing changed) and prints the one command to run in **your own terminal** on this machine (a second terminal window, or a second ssh session); Claude waits and continues after;
4. shows you **enroll's real plan**: enroll can't ask you to type `yes` here, so the first run prints the plan with a short hash and stops. Read it; if you agree, approve the second step, `./setup.sh install --claude --plan-ok <hash>` (your password again). A different plan stops again;
5. relays each step and the **GitHub device code**: open the link, sign in, enter the code;
6. **checks the result** (`./setup.sh status`, the two agent services) and gives you the message to send a rack admin, who approves the machine.

`/join-rack status` checks a machine without changing anything; `/leave-rack` removes it (`./setup.sh remove --claude`). Updates the same way: `./setup.sh update --claude`, approved by you.

**The limits ([THREAT-MODEL rule 6](THREAT-MODEL.md#rule-6-setup-from-an-attended-claude-code-session)).** Claude sets up only the machine it is running on, in an attended session in **Manual** permission mode (Shift+Tab until it reads Manual: acceptEdits, auto, dontAsk and bypass modes are refused, and so are `claude -p`, SDK and CI runs). In Manual mode every command and every edit Claude makes is put to you first, and a setup step is refused while the clone has uncommitted changes. Every step that changes the machine needs your approval at the prompt, and root needs your password. Claude never runs setup on another computer, never scans your network, and never schedules anything. The checks behind `--claude` (environment variables and settings, the Claude Code process above setup, the hook's view of the permission mode) are **guardrails, not proof that you're there**: your approval and your password are the real gates, so only approve a step you want, at a machine you're sitting at.

### In a terminal, yourself

On the machine itself, in a terminal:

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git
cd sd-runner-rack
./setup.sh
```

`./setup.sh` walks you through five steps, says what each one does, and stops at the first problem with the fix:

1. **Checks.** A person at a real terminal (it refuses without one, and inside CI; with `--claude`, an attended Claude Code session on this machine instead of the terminal), Ubuntu 24.04 or 26.04 on x86_64. Then it runs itself again with `sudo`, saying why (with `--claude`: `sudo -A` and sudo's password window, or exit 5). Then **the clone**: it must belong to you, and it and every directory above it must be writable only by you or root (group-writable only by your own private group; never world-writable, so not under `/tmp`), with no local changes and nothing hidden from `git status` (`skip-worktree`, `assume-unchanged`). Root then builds a **root-owned snapshot of exactly your HEAD commit** from git's objects in `/opt/sdrr/src/<commit>` (`git archive` runs as you; root unpacks it and checks it hashes to that commit's tree), and runs everything after this from there, never from your clone's files. It shows the commit and how it relates to `origin/main` (as your clone last fetched it); a commit that isn't on `origin/main` is flagged with a WARNING.
2. **Node.js 22.** If the machine has a system-wide Node 22.18+ that root may run (owned by root, not group- or world-writable, nothing under `/home`), it uses it. Otherwise it installs the pinned Node 22 to `/opt/sdrr/node/<version>`. **The download is verified before use:** `SHASUMS256.txt` must carry a valid signature from a pinned Node.js release key (`images/keys/`), and the tarball's SHA-256 must match both that signed list and the pin in `images/flavors.Dockerfile` (the same Node the job images use). Never `curl | sh`, never a Node from your home folder (nvm): the agent runs as a service that can't read `/home`.
3. **`sdrr doctor`.** Checks the [hardware requirements](HARDWARE.md), security updates, VT-x/AMD-V, disk room, sleep settings, wired vs Wi-Fi. A `FAIL` line says what to fix; nothing is installed for the rack until it passes.
4. **`sdrr enroll`**, guided, in numbered steps:
   1. checks again (root, terminal, not CI, doctor);
   2. **one plan, one confirmation:** the list of what it will install. You type `yes` (there is no `--yes`). With `--claude` there is no terminal to type in: enroll prints the plan with a hash and stops, and your approval of `./setup.sh install --claude --plan-ok <hash>` (plus your sudo password) is the confirmation of exactly that plan;
   3. installs it (below), recording every change;
   4. verifies the loaded firewall rules, then runs the **full discovery self-test** in a real job container and shows each check as `PASS` or `FAIL`. The container must not reach or discover your router, your LAN or this machine, must not misuse the mirrors, and must reach GitHub. **It stops here if anything fails.**
   5. creates this machine's key;
   6. shows a **GitHub device code** in a box: open the link, sign in, enter the code;
   7. starts the agent's two services.
5. **Done.** It prints the machine id, owner, labels, slots, and that the machine is **waiting for a `runner-rack-admins` approval**. It gets no job before that.

**Run it again any time.** If a step failed, fix the cause and run `./setup.sh`: it resumes where it stopped (steps already done are skipped). On a machine that's set up, it says so and shows the status.

### What happens before the rack is published

Until a rack admin publishes `config/rack.json` (published as `rack_config_version: 1` on 2026-11-30, after the broker was deployed; [MANUAL-CHECKLIST.md](MANUAL-CHECKLIST.md#65-publish-configrackjson)), no machine can enroll. `./setup.sh` reads the `config/rack.json` **committed** at your clone's HEAD (a local edit doesn't count) and, if it isn't published:

1. runs the step 1 checks that change nothing: a person at a terminal (or, with `--claude`, an attended Claude Code session), not CI, Ubuntu 24.04/26.04 on x86_64;
2. **looks for** a system-wide Node 22.18+, and **doesn't install one**: there is nothing to install it for yet;
3. if it found one, runs `sdrr doctor` from your clone, as you (like `./setup.sh status`);
4. says it stopped, that **nothing on this machine was changed**, the doctor result, and a `Rack readiness: NOT READY` list of what the admin still has to do (deploy the broker, publish `config/rack.json`, record the runner group id);
5. exits with **code 4**.

It never asks for `sudo`, makes no snapshot, installs no package and writes nothing outside your clone. The only thing it may write is the workspace links in your clone's own `node_modules/@sdrr` (as you), which doctor needs. Once the publish PR is merged: `git pull`, then `./setup.sh` again. `./setup.sh status` on a machine with nothing installed starts with the same `Rack readiness:` line.

## What setup installs

Every download comes from the vendor's official source and is checked against a pinned checksum, signature or key fingerprint before use. Everything is recorded, and `./setup.sh remove` undoes all of it.

- **Node.js 22**, only if no usable system-wide Node is there (step 2), in `/opt/sdrr/node/<version>`, root-owned. Recorded by `setup.sh` itself in `/var/lib/sdrr-setup/manifest`, with `curl`, `gpg`, `gpgv` or `xz-utils` if it had to install them from Ubuntu's archive for the download.
- **A locked system user, `sdrr-agent`**: a system uid with its own group, no login shell (`/usr/sbin/nologin`), a locked password, no home. Only the agent's network side runs as it. It's never a job's uid (jobs are `61000`/`61001` inside their containers). An existing `sdrr-agent` account is used only if it is exactly that; otherwise enroll stops.
- **Docker Engine** from Docker's official apt repo (signing key fingerprint pinned), run as a **separate rack instance** (`sdrr-docker.service`, socket `/run/sdrr/docker.sock`). If the machine already has a Docker apt source, enroll uses it only when it's signed (`signed-by`) by a keyring holding exactly Docker's pinned key; otherwise it stops and says how to fix it, and never changes your file. **The system `docker.service` the package brings isn't started:** enroll installs the packages with service starts denied (a temporary `/usr/sbin/policy-rc.d` that denies starts only while enroll runs, removed right after, and by `remove` if enroll was killed; one you already have is left alone, and then Docker may start), then disables it. If an install changes `net.ipv4.ip_forward` anyway, enroll puts your value back and stops, asking for a reboot before you run setup again. The rack engine starts the system `containerd` itself.
- **IPv4 forwarding** (`net.ipv4.ip_forward=1`) for the rack's NAT. If it was off, enroll turns it on and the rack rules drop every forwarded packet that isn't rack traffic, so the machine doesn't start routing for anything else. If it was already on (your own Docker, VMs or a subnet router), your forwarding is left alone. Remove puts the old value back.
- **The hardened runtime** chosen in M2: gVisor (`runsc`) or a micro-VM runtime.
- **nftables rules** (table `inet sdrr`) for the `sdrr0` (jobs) and `sdrr-svc` (mirrors) bridges.
- **The rack image flavors** (pinned digests) and the **cache mirrors** (see [CACHING.md](CACHING.md)).
- **The agent, as two systemd services** running a **root-owned copy** of the agent's code and of `config/rack.json` in `/opt/sdrr/agent/<version>-<hash>/`, never your clone (see [ARCHITECTURE.md](ARCHITECTURE.md#trust-boundaries)):
  - `sdrr-agent.service` (root): the firewall rules, the rack engine, the job containers, scratch, the mirrors. It never talks to the broker.
  - `sdrr-agent-net.service` (the locked `sdrr-agent` user, no capabilities, read-only system): the machine key (`/etc/sdrr-agent/machine.key`, 0600, its own), the broker calls, the status file.

  They talk only over a local socket (`/run/sdrr-agent/agent.sock`) that only root and the `sdrr-agent` group can open. Enroll copies the agent only from `setup.sh`'s root-owned snapshot of one commit (every directory and file in it must be root's alone; a git clone is refused when root runs it on a real machine), and the commit is written to `COMMIT` in the copy. git only ever runs as the clone's owner (no supplementary groups, no system or global config, no hooks), never as root on your repository. Your clone may sit in your home folder, which the services can't read.
- **The installed entry point, `/usr/local/sbin/sdrr-setup`** (root-owned), and the snapshot it runs: after enroll, `./setup.sh status`, `pause`, `resume`, `test` and `remove` hand over to it (with `sudo` where needed), so day-to-day commands never run your clone's files as root. `./setup.sh update` moves it to the new commit and deletes older snapshots. Recorded in `/var/lib/sdrr-setup/manifest`.

**What this protects, and what it doesn't.** Root runs only a root-owned copy of a commit, so a file changed in your clone (or by anyone who can write to it, which the checks above refuse) never reaches root, and nothing you run day to day executes your clone. `./setup.sh` and `./setup.sh update` themselves are your clone's `setup.sh` running as root (something has to bootstrap the snapshot); so is `./setup.sh remove` when enroll stopped before the installed copy existed. It does **not** protect against someone who controls your account: they control your clone, so they can make a commit there and have it installed by the next `./setup.sh` or `./setup.sh update` you run. That's why the commit and its relation to `origin/main` are printed every time: check them.
- **Host hygiene:** unattended-upgrades on, sleep and suspend off, and SSH key-only login (if sshd is installed and some account has a key).

**One rack configuration.** `config/rack.json` (reviewed by PR, version and content hash) is the only source of the rack's settings: broker, runtime, images, networks, resolvers, mirrors, limits. This machine's `/etc/sd-runner-rack/agent.json` holds only what is its own (its id and public key, its slot count from the hardware, what enroll recorded about its LAN); any other field in it is refused. The broker gives jobs only to machines on the current `config/rack.json` and at least its `min_agent_version`; any other machine is told it's **outdated** and how to fix it.

## Day to day

```bash
./setup.sh status     # health, isolation, approval, versions, current jobs (no sudo: reads /run/sdrr-status/status.json, which holds no secrets)
./setup.sh pause      # finish the current job, then take no more
./setup.sh resume
./setup.sh test       # verify the rules and run the full isolation self-test (changes nothing)
./setup.sh update     # bring this machine to the rack's current version (below)
```

Once the machine is enrolled, these run the **installed copy** (`/usr/local/sbin/sdrr-setup`, the snapshot of the commit you installed), not your clone: run them without `sudo`, they ask for it themselves. `sudo sdrr-setup <command>` is the same thing from any directory. Each runs the `sdrr` CLI with the verified Node (`sdrr status`, `pause`, `resume`, `isolate --test`). For `sudo sdrr cache purge` (wipe all mirrors and their cached data), use the installed copy too: `sudo <node> /opt/sdrr/src/<commit>/packages/cli/src/index.ts cache purge`, with the verified Node (`/opt/sdrr/node/<version>/bin/node`, or `/usr/bin/node` if setup used the system one); never `sudo` a CLI from your clone. `sdrr doctor` needs no root: `npx sdrr doctor` after `npm ci --ignore-scripts` is fine.

## Updating a machine

When `./setup.sh status` (or a rack admin) says the machine is **OUTDATED**, the broker gives it no jobs until you run:

```bash
./setup.sh update
```

It refuses if your clone isn't yours alone (as in step 1), has local changes or files hidden from `git status`, or isn't on `main`. Then, as you (git uses your credentials, never root on your repository): `git fetch` and a **fast-forward only** to `origin/main`. What is enforced is what git in your clone reports: the branch is `main`, your HEAD is an ancestor of the fetched `origin/main`, and afterwards it equals it. That keeps an honest clone on reviewed `main`; it can't stop someone who controls your account from rewriting the clone (see "What this protects" above). Then, as root: a new root-owned snapshot of that commit (shown, with its relation to `origin/main`), and from it (`sdrr update`) a fresh root-owned copy of the agent and `config/rack.json`, the firewall rules re-applied if the rack config changed them and verified, the **full self-test** (if it fails, it stops before restarting anything, and the agent takes no jobs until it passes), then both services restarted, and `/usr/local/sbin/sdrr-setup` moved to the new commit (if anything fails, it stays on the old one). It prints the versions before and after. A change of the rack's runtime or networks can't be applied in place: it says so, and you remove and set up again.

Rack admins see every machine's version, rack-config hash, current/outdated and last-seen time with `sdrr rack` (you sign in to GitHub; org members only, read-only).

## Removing a machine

```bash
./setup.sh remove
```

(No `sudo` in front: it asks for it, and runs the installed copy as root, not your clone. If enroll stopped before the installed copy existed, there is none to run: then, as for `./setup.sh` and `./setup.sh update`, your clone's own `setup.sh` is what runs as root, and it makes a root-owned snapshot of your HEAD first, as in step 1.)

First `sdrr remove`: it revokes the machine with the broker and deletes its runners from GitHub, then uninstalls everything enroll installed, replaying the install manifest in reverse: both agent services, the socket directory, the `sdrr-agent` user and group, the machine key, the rack's Docker instance, runtime, images, mirrors and their data, and the firewall rules. **The firewall rules go only once nothing can still run a job:** `sdrr-agent`, `sdrr-agent-net` and `sdrr-docker` must all be stopped (`systemctl is-active`) and the rack's containerd namespace must hold no container (`ctr --namespace sdrr containers list`). If any of that fails, remove keeps the rules and everything installed before them (forwarding, runtime, packages), says why, and exits 1. Then `setup.sh` undoes what it added itself (its Node, the download tools, the snapshots in `/opt/sdrr/src`, `/usr/local/sbin/sdrr-setup`). If `sdrr remove` couldn't finish, Node is kept so you can run remove again once the cause is fixed.

Afterwards, `sdrr doctor` should show nothing left behind. If the broker couldn't be reached, remove still cleans the machine, exits 1, and tells you to ask a rack admin to revoke it.

Exit codes for `setup.sh` and every `sdrr` command: 0 ok, 1 problem found or failed, 2 usage error, 3 refused by a safety guard (no terminal, CI, not root, a clone that isn't yours alone, local changes, enroll stopped before registering); `setup.sh` only: 4 the rack isn't published yet (nothing was changed), 5 with `--claude`, the sudo step needs you in a terminal (no password window possible; nothing was changed).

## (Optional) Find candidate machines on your network

From your usual computer, after `npm ci --ignore-scripts` in a clone:

```bash
npx sdrr scan
```

- It only reports. It never logs in or changes anything.
- It works only on your own network, and only when you run it by hand in a terminal.
- Each candidate is then set up **on that machine**, by a person there, with `./setup.sh`.

## Troubleshooting

| Symptom | First check |
|---------|-------------|
| `OUTDATED` in `./setup.sh status` | Run `./setup.sh update`. |
| `isolation: FAILED` | Did a VPN or OS update reset the firewall? `./setup.sh test` shows each check. |
| `unhealthy`, no jobs | `./setup.sh status`. The agent refuses work until isolation passes. |
| "the agent hasn't reported yet" | `systemctl status sdrr-agent sdrr-agent-net`: the network side writes the status file. No network side means no jobs. |
| `pending approval` | Ask a rack admin. |
| Jobs fail with "lost communication" | Wi-Fi drops. Use Ethernet. |
| Jobs stay queued on GitHub | Is the repo in the runner group, and do the `runs-on` labels match (`linux`, `x64` vs `arm64`, `img-*`)? See [USING-THE-RACK.md](USING-THE-RACK.md). |
