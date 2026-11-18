# Adding a machine to the rack

> **Planned interface.** None of these commands exist yet. This doc is the spec they'll be built against.

## Before you start

**Use a spare machine, never your daily laptop.** Jobs run code from many repos. Even with isolation in place, the machine should hold nothing you'd mind losing.

| Need | Ubuntu 24.04 / 26.04 | macOS 14+ | Windows 11 **Pro / Enterprise** |
|------|---------------------|-----------|------------|
| Admin rights | `sudo` | an admin account | an admin PowerShell |
| Node.js 20+ and git | `apt` / nodesource | Homebrew | winget |
| Sandbox runtime | Docker Engine | Built in (Virtualization.framework) | Hyper-V (enabled by `enroll`; virtualization must be on in the BIOS) |
| Job OS offered | Linux | macOS (Apple Silicon only) and Linux | Linux (Windows guests pending licensing) |
| Disk free | 30 GB+ | 100 GB+ (macOS golden image + Xcode) | 60 GB+ |
| RAM | 8 GB+ | 16 GB+ recommended (VMs) | 16 GB+ recommended (VMs) |
| Power | Plugged in, sleep disabled (`doctor` checks this) | same | same |

You also need a GitHub account in the `Saturday-Drive` org, and membership in the rack team (ask an admin).

**Recommended:** put the machine on your router's **guest Wi-Fi**, or a VLAN if your router supports one. The engine already keeps jobs off your LAN; this adds a second layer. See [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md).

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

This only reads. It reports the OS, CPU, RAM, disk, sleep settings, auto-updates, the container runtime, whether the firewall is available, and whether the machine is on a guest network.

## 3. (Optional) Find candidate machines on your network

Run this from your usual computer if you have several spare machines and want to see which are reachable and suitable:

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
1. It runs `doctor` again.
2. It sets up the sandbox: the container runtime on Linux, or the VM runtime and golden image on macOS and Windows (this download or build can take a while).
3. It installs the network filtering and **tests it from inside a real sandbox**: it confirms the sandbox can't reach or discover your router, your LAN, this machine's processes or its Wi-Fi, and that it can reach GitHub.
4. It shows a code. Open the link, sign in to GitHub and enter the code to approve the machine.
5. It installs and starts the background agent.

## 5. Day to day

```bash
npx sdrr status          # health, isolation result, current job, last jobs
sudo npx sdrr pause      # finish the current job, then take no more
sudo npx sdrr resume
npx sdrr isolate --test  # re-run the full isolation test
```

Need the machine back for an hour? Run `pause`.

## 6. Removing a machine

```bash
sudo npx sdrr remove
```

This revokes the machine with the broker, removes the agent, the sandbox user or images, and the firewall rules, and deletes its runners from GitHub. Afterwards, `sdrr doctor` should show nothing left behind.

## Troubleshooting

| Symptom | First check |
|---------|-------------|
| `isolation: FAILED` | Did a VPN or OS update reset the firewall? Run `sdrr isolate --test` for details. |
| `unhealthy`, no jobs | `sdrr status`. The agent refuses work until isolation passes. |
| Jobs stay queued on GitHub | Is the repo in the runner group, and do the `runs-on` labels match? See [USING-THE-RACK.md](USING-THE-RACK.md). |
