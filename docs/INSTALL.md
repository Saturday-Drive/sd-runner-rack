# Adding a machine to the rack

> **Planned interface.** None of these commands exist yet. This doc is the spec they'll be built against.

## Before you start

**Use a spare machine, never your daily laptop.** Jobs run code from many repos. Even with isolation in place, the machine should hold nothing you'd mind losing. Check that the machine qualifies in [HARDWARE.md](HARDWARE.md); old machines are usually best on Ubuntu.

You need only:
- **Admin rights** on the machine: `sudo` on Ubuntu/macOS, an admin PowerShell on Windows.
- **git and Node.js 20+**, to run the engine. A one-line bootstrap script, so you don't need Node, may come later.
- A GitHub account in the `Saturday-Drive` org, plus membership in the rack team (ask an admin).

**`sdrr enroll` installs everything else** (next section). Don't install Docker yourself for the rack. If Docker or Docker Desktop is already installed, the rack leaves it alone and uses its own separate engine.

**Recommended:** put the machine on your router's **guest Wi-Fi**, or a VLAN if your router supports one. See [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md).

## What `sdrr enroll` installs

Every download comes from the vendor's official source and is checked against a pinned checksum, signature or key fingerprint before use. Everything is recorded, and `sdrr remove` undoes all of it.

| Ubuntu host | macOS host | Windows host |
|-------------|-----------|--------------|
| Docker Engine from Docker's official apt repo (signing key fingerprint pinned), run as a **separate rack instance** | Lima (official release, checksum verified) | The Hyper-V feature (**needs a reboot**; enroll continues afterwards with `sdrr enroll --resume`) |
| nftables rules (`inet sdrr`) | Hidden user `_sdrr`, a pf anchor, LaunchDaemons | An internal vSwitch `sdrr`, NetNat, and port ACLs |
| The rack runner image (pinned digest) | The rack VM: Ubuntu Server cloud image + cloud-init (Docker Engine, nftables, runner image) | The rack VM: Ubuntu Server cloud image + cloud-init (same contents) |
| The `sdrr-agent` systemd service | The `sdrr-agent` LaunchDaemon | The `sdrr-agent` Windows service |
| unattended-upgrades on, sleep off, SSH key-only (if sshd exists) | Auto-updates check, sleep off (on AC power) | Windows Update check, sleep off |

## 1. Get the engine

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git
cd sd-runner-rack
npm ci
npm run build
```

## 2. Check the machine

```bash
npx sdrr doctor
```

This only reads. It checks the [hardware requirements](HARDWARE.md), whether the OS still gets security updates, virtualization support, sleep settings and the network type (for example, guest Wi-Fi), and runs a short benchmark.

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
# Ubuntu / macOS
sudo npx sdrr enroll

# Windows (admin PowerShell)
npx sdrr enroll
```

What happens, in order (it stops at the first failure):
1. It runs `doctor` again, and shows the list of what it will install. You confirm.
2. It installs the components in the table above. On Windows, it reboots once and you run `sdrr enroll --resume`.
3. It starts a test job container and runs the **discovery self-test** inside it: the container must not reach or discover your router, your LAN, this machine's processes or its Wi-Fi, and it must reach GitHub.
4. It shows a code. Open the link, sign in to GitHub and enter the code to approve the machine.
5. It starts the background agent.

## 5. Day to day

```bash
npx sdrr status          # health, isolation result, current job, last jobs
sudo npx sdrr pause      # finish the current job, then take no more
sudo npx sdrr resume
npx sdrr isolate --test  # re-run the full isolation test
```

## 6. Removing a machine

```bash
sudo npx sdrr remove
```

This revokes the machine with the broker and deletes its runners from GitHub. It then uninstalls everything enroll installed: the agent, the rack VM, the rack's Docker instance and images, firewall rules, users and switches. On Windows it asks before turning Hyper-V off, in case you use it for something else. Afterwards, `sdrr doctor` should show nothing left behind.

## Troubleshooting

| Symptom | First check |
|---------|-------------|
| `isolation: FAILED` | Did a VPN or OS update reset the firewall? Run `sdrr isolate --test` for details. |
| `unhealthy`, no jobs | `sdrr status`. The agent refuses work until isolation passes. |
| Jobs stay queued on GitHub | Is the repo in the runner group, and do the `runs-on` labels match (`linux`, and `x64` vs `arm64`)? See [USING-THE-RACK.md](USING-THE-RACK.md). |
