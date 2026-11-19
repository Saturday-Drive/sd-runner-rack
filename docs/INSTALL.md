# Adding a machine to the rack

> **Planned interface.** None of these commands exist yet. This doc is the spec they'll be built against.

## Before you start

**v1 accepts Ubuntu 24.04 / 26.04 LTS machines only.** macOS and Windows hosts come in v1.1. Old Macs and PCs can join now by installing Ubuntu; see [HARDWARE.md](HARDWARE.md).

**Use a spare machine, never your daily laptop.** Jobs run code from many repos. Even with isolation in place, the machine should hold nothing you'd mind losing.

You need only:
- `sudo` on the machine;
- **git and Node.js 22.18 or newer**, to run the engine (a bootstrap script without Node may come later). **Node must be installed system-wide** (e.g. `/usr/bin/node` or `/usr/local/bin/node`, owned by root), not through nvm in your home folder: the agent service runs as root with `ProtectHome=yes`, so it can't use a node under `/home`, and enroll refuses one;
- a GitHub account in the `Saturday-Drive` org.

An admin approves every new machine (step 4).

**`sdrr enroll` installs everything else.** Don't install Docker yourself for the rack. If Docker is already installed, the rack leaves it alone and runs its own separate engine.

**Strongly recommended:**
- **Wired Ethernet.** Wi-Fi drops make jobs fail with "runner lost communication", and `doctor` warns about it.
- **Your router's guest network**, or a VLAN if your router supports one. See [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md).

## What `sdrr enroll` installs

Every download comes from the vendor's official source and is checked against a pinned checksum, signature or key fingerprint before use. Everything is recorded, and `sdrr remove` undoes all of it.

- **Docker Engine** from Docker's official apt repo (signing key fingerprint pinned), run as a **separate rack instance** (`sdrr-docker.service`, socket `/run/sdrr/docker.sock`). If the machine already has a Docker apt source, enroll uses it only when it's signed (`signed-by`) by a keyring holding exactly Docker's pinned key; otherwise it stops and says how to fix it, and never changes your file.
- **IPv4 forwarding** (`net.ipv4.ip_forward=1`) for the rack's NAT. If it was off, enroll turns it on and the rack rules drop every forwarded packet that isn't rack traffic, so the machine doesn't start routing for anything else. If it was already on (your own Docker, VMs or a subnet router), your forwarding is left alone. `sdrr remove` puts the old value back.
- **The hardened runtime** chosen in M2: gVisor (`runsc`) or a micro-VM runtime.
- **nftables rules** (table `inet sdrr`) for the `sdrr0` (jobs) and `sdrr-svc` (mirrors) bridges.
- **The rack image flavors** (pinned digests) and the **cache mirrors** (see [CACHING.md](CACHING.md)).
- **The `sdrr-agent` systemd service**, running a **root-owned copy** of the agent's code in `/opt/sdrr/agent/<version>-<hash>/`, never your clone. Your clone may sit in your home folder, which the service can't read (`ProtectHome=yes`), and anything that can change your files would otherwise control code that runs as root. `sdrr remove` deletes the copy.
- **Host hygiene:** unattended-upgrades on, sleep and suspend off, and SSH key-only login (if sshd is installed).

## 1. Get the engine

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git
cd sd-runner-rack
npm ci --ignore-scripts
```

## 2. Check the machine

```bash
npx sdrr doctor
```

This only reads. It checks the [hardware requirements](HARDWARE.md), whether the OS still gets security updates, VT-x/AMD-V, disk room for images and mirrors, sleep settings, and wired vs Wi-Fi, and runs a short benchmark. On macOS or Windows it explains the options (install Ubuntu, or wait for v1.1).

## 3. (Optional) Find candidate machines on your network

From your usual computer:

```bash
npx sdrr scan
```

- It only reports. It never logs in or changes anything.
- It works only on your own network, and only when you run it by hand in a terminal.
- Next to each candidate, it prints the command to run **on** that machine.

## 4. Enroll the machine (on the machine itself)

```bash
sudo npx sdrr enroll
```

What happens, in order (it stops at the first failure):
1. It runs `doctor` again, and shows the list of what it will install. You confirm.
2. It installs everything above and pulls the images. This takes a while the first time.
3. It starts a test job container and runs the **discovery self-test** inside it: the container must not reach or discover your router, your LAN or this machine, must not misuse the mirrors, and must reach GitHub.
4. It shows a code. Open the link, sign in to GitHub and enter the code. The machine then waits for **an admin's approval**, and `sdrr status` shows `pending approval`.
5. Once approved, the agent starts and keeps one warm runner ready.

## 5. Day to day

```bash
npx sdrr status          # health, isolation result, approval state, current job, cache sizes (no sudo: reads /run/sdrr-status/status.json, which holds no secrets)
sudo npx sdrr pause      # finish the current job, then take no more
sudo npx sdrr resume
npx sdrr isolate --test  # re-run the full isolation test
sudo npx sdrr cache purge  # wipe all mirrors and cached data
```

## 6. Removing a machine

```bash
sudo npx sdrr remove
```

This revokes the machine with the broker and deletes its runners from GitHub. It then uninstalls everything enroll installed: the agent, the rack's Docker instance, runtime, images, mirrors and their data, and the firewall rules. Afterwards, `sdrr doctor` should show nothing left behind.

## Troubleshooting

| Symptom | First check |
|---------|-------------|
| `isolation: FAILED` | Did a VPN or OS update reset the firewall? Run `sdrr isolate --test` for details. |
| `unhealthy`, no jobs | `sdrr status`. The agent refuses work until isolation passes. |
| `pending approval` | Ask a rack admin. |
| Jobs fail with "lost communication" | Wi-Fi drops. Use Ethernet. |
| Jobs stay queued on GitHub | Is the repo in the runner group, and do the `runs-on` labels match (`linux`, `x64` vs `arm64`, `img-*`)? See [USING-THE-RACK.md](USING-THE-RACK.md). |
