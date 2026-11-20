---
description: Add THIS computer to the rack (or check it, or take it out), guided step by step in this attended session. Checks the machine read-only first, explains every step, runs `./setup.sh <cmd> --claude` only after the person approves it at the permission prompt, tells the person how and when to type the sudo password (never into the chat), verifies afterwards, and ends with what the rack admin still has to do. Usage /join-rack [status | leave].
---

Mode: `$ARGUMENTS` (empty = join this machine; `status` = check only, change nothing; `leave` = take it out of the rack, as `/leave-rack`).

You are helping the person **sitting at this computer** add it to the sd-runner-rack. Talk to them in plain words (they may not know the project). The rules below are THREAT-MODEL rule 6 as Nico changed it on 2026-11-20 (`docs/THREAT-MODEL.md`); load the `sdrr-rules` skill if you will change anything.

## Hard limits (say them once, briefly, before the first change)
- **This machine only.** Never ssh, scp or otherwise act on another computer, never scan or discover the network (`sdrr scan` is the person's own command), never schedule anything.
- **One approved step at a time.** Every command that changes the machine (`./setup.sh`, `./setup.sh update|remove|pause|resume|test`) runs only through the permission prompt, which the person answers. The session must be in **Manual** mode (the hook refuses these steps in auto, dontAsk or bypass mode, and `./setup.sh --claude` refuses a `claude -p` or bypass session). If a step is refused for the mode, tell the person to press Shift+Tab until the mode reads Manual (or start `claude` without flags), then retry. Never suggest a bypass, `claude -p`, an allow rule for setup, or `NOPASSWD`.
- **The person authenticates root; you never see the password.** Never ask for it, never type it, never pipe anything into `sudo`, never set `SUDO_ASKPASS` or use `sudo -A`/`-S` yourself (the hook denies those). `./setup.sh <cmd> --claude` does it: on a machine with a desktop and an askpass helper, sudo opens **its own password window on this screen**; otherwise setup stops with **exit 5** before changing anything and prints the one command the person runs **in their own terminal** on this machine.
- **The rack admin's steps stay the admin's**: approving this machine at the broker and choosing which repos use the rack. You hand those commands over; you never run them.
- **Be honest:** v1 is tested against fakes only (`docs/MANUAL-CHECKLIST.md`). Never say the machine "works" or "is isolated" beyond what `./setup.sh status` and `./setup.sh test` printed.

## 1. Look at the machine (read-only, no prompt needed)
Run these and summarise in a short table (requirement, what this machine has, OK/not):
- `cat /etc/os-release`, `uname -m`, `nproc`, `free -g`, `df -h /`, `lsblk -d -o NAME,ROTA,SIZE,MODEL`, `systemd-detect-virt`, `ip -br link` (wired vs Wi-Fi: interface names only, never addresses), `echo "${DISPLAY:-}${WAYLAND_DISPLAY:-}"` (a desktop: can sudo open a password window?), `command -v node && node --version`.
- Compare with `docs/HARDWARE.md` "Hard requirements" (read it now): **v1 needs Ubuntu 24.04 or 26.04 LTS on x86_64**, 60 GB free, 4 GB RAM minimum (8+ recommended), an SSD, wired Ethernet recommended. Other OS: stop and explain the options in HARDWARE.md (install Ubuntu; macOS/Windows hosts come in v1.1).
- `git status --short` and `git log -1 --oneline` (a clean clone of `main`; setup refuses local changes) and `git rev-parse --abbrev-ref HEAD`.
- `./setup.sh status`: the `Rack readiness:` line says whether a rack admin has published the rack yet, and (if Node is there) the machine's state.
- `ls /usr/local/sbin/sdrr-setup` (exists = already enrolled: go to the `status` checks below instead of joining).
- Also tell them: **use a spare machine, never a daily laptop** (jobs run code from many repos), and their router's guest network if it has one (`docs/INSTALL.md` "Before you start").

If `$ARGUMENTS` is `status`, also run `./setup.sh status` (and `sudo`-free checks only), report, and stop here.

## 2. Explain the plan, then ask
Before the first change, read `docs/INSTALL.md` "Set it up" and "What setup installs" and tell the person, in a few lines: the five setup steps, what gets installed (Node if needed, a locked `sdrr-agent` user, a separate rack Docker engine, the gVisor runtime, firewall rules, the agent's two services, the `sdrr-setup` entry point), that everything is recorded and `./setup.sh remove` undoes it, the full isolation self-test that must pass before anything is registered, and the GitHub sign-in at the end. Show the commit they will install (`git log -1`) and say it should be on `origin/main`.

Then say how root will be authenticated **on this machine**:
- desktop session (`DISPLAY`/`WAYLAND_DISPLAY` set) **and** one of `/usr/lib/openssh/gnome-ssh-askpass`, `/usr/bin/ssh-askpass`, `/usr/bin/ksshaskpass`, `/usr/bin/lxqt-openssh-askpass` installed: "a password window from sudo will appear on this screen; type your password there, not here";
- otherwise: "setup will stop before root and print one command for you to run in another terminal on this machine (a second terminal window, or a second ssh session); I can't take a password and won't". They may install `ssh-askpass-gnome` themselves first if they want the window.

Ask whether to go ahead. Only an explicit yes from the person continues.

## 3. Install (one approved step)
Run `./setup.sh install --claude` **with `run_in_background: true`** (the GitHub device code appears while it waits, and the sign-in can take minutes). Tell the person: "approve the prompt; then watch for sudo's password window". Then read the output as it arrives and relay:
- each `Step n/5` and `Step n/7` line, in one short line each;
- the **GitHub device code box** as soon as it appears: the link and the code, and "open it, sign in with your Saturday-Drive GitHub account, enter the code";
- any `FAIL`, `refused` or `Fix:` line verbatim, then stop and explain the fix. Never retry a refused step by another route.

Exit codes: 0 done; **4** the rack isn't published yet (nothing changed: say a rack admin must publish `config/rack.json` first; `git pull` and `/join-rack` again after); **5** the sudo step needs their terminal: give them exactly the command setup printed (`cd <clone> && ./setup.sh install`), say they will be asked for their password and to type `yes` at the plan and do the device-code sign-in there, and wait until they say it's done; 3 a safety refusal (explain it, don't work around it); 1 a failure (show the `Fix:`).

## 4. Verify (read-only)
- `./setup.sh status` (expect `pending approval` until the admin approves);
- `systemctl is-active sdrr-agent sdrr-agent-net sdrr-docker` and `systemctl show -p User sdrr-agent-net` (expect `User=sdrr-agent`);
- `./setup.sh test --claude` re-checks the rules and runs the full self-test (it needs root: an approved step again, the same password window or exit 5).
Report exactly what these printed. Remember the status file is a report written by the unprivileged side, not proof (THREAT-MODEL "What a compromise of each agent process gets").

## 5. What the rack admin still does (hand over, never run)
Print this for the person to send to a `runner-rack-admins` member (`docs/ADMIN-SETUP.md`, `docs/MANUAL-CHECKLIST.md` 8.3), with the machine id from the enroll summary:
```bash
# on the admin's own computer, signed in with gh as a runner-rack-admins member
BROKER=https://<broker host from config/rack.json>
curl -fsS -H "Authorization: Bearer $(gh auth token)" "$BROKER/machines" | jq '.machines[] | {machine_id, status, owner}'
curl -fsS -X POST -H "Authorization: Bearer $(gh auth token)" "$BROKER/machines/<machine id>/approve" | jq
```
Which repos use the rack is the admin's too (the runner group's repository list plus `config/runner-group.json`, by PR; `docs/ADMIN-SETUP.md`). Day to day for the owner: `./setup.sh status`, `./setup.sh update` when it says OUTDATED (via `/join-rack` again, or in their terminal), `/leave-rack` to take it out.

## `leave`
Follow `/leave-rack` (`.claude/commands/leave-rack.md`).
