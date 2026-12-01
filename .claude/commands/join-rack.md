---
description: Add THIS computer to the rack (or check it, or take it out), guided step by step in this attended session. Checks the machine read-only first, explains every step, runs `./setup.sh <cmd> --claude` only after the person approves it at the permission prompt, tells the person how and when to type the sudo password (never into the chat), verifies afterwards, and ends with what the rack admin still has to do. Usage /join-rack [status | leave].
---

Mode: `$ARGUMENTS` (empty = join this machine; `status` = check only, change nothing; `leave` = take it out of the rack, as `/leave-rack`).

You are helping the person **sitting at this computer** add it to the sd-runner-rack. Talk to them in plain words (they may not know the project). The rules below are THREAT-MODEL rule 6 as Nico changed it on 2026-11-20 (`docs/THREAT-MODEL.md`); load the `sdrr-rules` skill if you will change anything.

## Hard limits (say them once, briefly, before the first change)
- **This machine only.** Never ssh, scp or otherwise act on another computer, never scan or discover the network (`sdrr scan` is the person's own command), never schedule anything.
- **One approved step at a time.** Every command that changes the machine (`./setup.sh`, `./setup.sh update|remove|pause|resume|test`) runs only through the permission prompt, which the person answers. The session must be in **Manual** mode (the hook refuses these steps in acceptEdits, auto, dontAsk or bypass mode, and while the clone has uncommitted changes; `./setup.sh --claude` refuses a `claude -p` or bypass session). If a step is refused for the mode, tell the person to press Shift+Tab until the mode reads Manual (or start `claude` without flags), then retry. Never edit `setup.sh`, the hooks or the settings in this clone, never wrap a setup command to get past the hook, and never suggest a bypass, `claude -p`, an allow rule for setup, or `NOPASSWD`.
- **The person authenticates root; you never see the password.** Never ask for it, never type it, never pipe anything into `sudo`, never set `SUDO_ASKPASS` or use `sudo -A`/`-S` yourself (the hook denies those). `./setup.sh <cmd> --claude` does it: on a machine with a desktop and an askpass helper, the **system's password window (askpass)** opens on this screen right after the person approves the step (tell them to expect it then, and only then); otherwise, or if their sudo needs no password at all, setup stops with **exit 5** before changing anything and prints the one command the person runs **in their own terminal** on this machine.
- **The rack admin's steps stay the admin's**: approving this machine at the broker and choosing which repos use the rack. You hand those commands over; you never run them.
- **Be honest:** v1 is tested against fakes only (`docs/MANUAL-CHECKLIST.md`). Never say the machine "works" or "is isolated" beyond what `./setup.sh status` and `./setup.sh test` printed.

## 0. The guard's Node (first, on a fresh machine)
The project's guard hook needs Node.js 22.18+ **with TypeScript support**. Ubuntu's own `nodejs` package (22.22.1 on 26.04) is new enough but built without it, and has no `npm` (issue #20). If the session-start note says `FIRST: ... ./setup.sh node`, or your setup steps are refused with `needs Node.js 22.18+ with TypeScript support`: the guard is running as its bash fallback, which refuses every setup, sudo, ssh and scan command. Tell the person to run, **themselves, in a terminal on this machine**: `cd <this clone> && ./setup.sh node` (it installs the pinned Node, signature and checksum verified, to `/opt/sdrr/node`; `./setup.sh remove` undoes it; you can't run it, by design), then restart `claude` and `/join-rack` again. Don't work around the fallback.

## 1. Look at the machine (read-only, no prompt needed)
Run these and summarise in a short table (requirement, what this machine has, OK/not):
- `cat /etc/os-release`, `uname -m`, `nproc`, `free -g`, `df -h /`, `lsblk -d -o NAME,ROTA,SIZE,MODEL`, `systemd-detect-virt`, `ip -br link` (wired vs Wi-Fi: interface names only, never addresses), `echo "${DISPLAY:-}${WAYLAND_DISPLAY:-}"` (a desktop: can sudo open a password window?), `command -v node && node --version`.
- Compare with `docs/HARDWARE.md` "Hard requirements" (read it now): **v1 needs Ubuntu 24.04 or 26.04 LTS on x86_64**, 60 GB free, 4 GB RAM for a standard machine (8+ recommended; from 3.0 GiB up to the 4 GB class it joins as a low-memory `sd-rack-small` machine with one small slot, see HARDWARE "Low-memory machines"; below 3 GiB it can't join), an SSD, wired Ethernet recommended. Other OS: stop and explain the options in HARDWARE.md (install Ubuntu; macOS/Windows hosts come in v1.1).
- `id -u`: **0 means this Claude Code session runs as root** (a root login, typical on a cloud server or VPS, or `sudo claude`). Stop here. Setup and the hook refuse every machine step in a root session, because root would come without the person typing a password (rule 6). Tell them to log in as a normal user with sudo rights, clone the repo as that user, start `claude` there and run `/join-rack` again. If the server only has root, they create that user themselves first, in their own terminal (`adduser <name>`, then `usermod -aG sudo <name>`).
- `git status --short` and `git log -1 --oneline` (a clean clone of `main`; setup refuses local changes) and `git rev-parse --abbrev-ref HEAD`.
- `./setup.sh status`: the `Rack readiness:` line says whether a rack admin has published the rack yet, and (if Node is there) the machine's state.
- `ls /usr/local/sbin/sdrr-setup` (exists = already enrolled: go to the `status` checks below instead of joining).
- Also tell them: **use a spare machine, never a daily laptop** (jobs run code from many repos), and their router's guest network if it has one (`docs/INSTALL.md` "Before you start").

If `$ARGUMENTS` is `status`, also run `./setup.sh status` (and `sudo`-free checks only), report, and stop here.

## 2. Explain the plan, then ask
Before the first change, read `docs/INSTALL.md` "Set it up" and "What setup installs" and tell the person, in a few lines: the five setup steps, what gets installed (Node if needed, a locked `sdrr-agent` user, a separate rack Docker engine, the gVisor runtime, firewall rules, the agent's two services, the `sdrr-setup` entry point), that everything is recorded and `./setup.sh remove` undoes it, the full isolation self-test that must pass before anything is registered, and the GitHub sign-in at the end. Show the commit they will install (`git log -1`) and say it should be on `origin/main`.

Then say how root will be authenticated **on this machine**:
- desktop session (`DISPLAY`/`WAYLAND_DISPLAY` set) **and** one of `/usr/lib/openssh/gnome-ssh-askpass`, `/usr/bin/ssh-askpass`, `/usr/bin/ksshaskpass`, `/usr/bin/lxqt-openssh-askpass` installed: "right after you approve each setup step, the system's password window (askpass) appears on this screen; type your password there, never here, and be suspicious of a password window at any other moment";
- otherwise: "setup will stop before root and print one command for you to run in another terminal on this machine (a second terminal window, or a second ssh session); I can't take a password and won't". They may install `ssh-askpass-gnome` themselves first if they want the window. If `sudo -n true` would succeed for them (NOPASSWD), setup refuses to use it from Claude (exit 5) and they run the root steps themselves.

Ask whether to go ahead. Only an explicit yes from the person continues.

## 3. Install (two approved steps: the run, then the real plan)
Run `./setup.sh install --claude` **with `run_in_background: true`** (it can wait minutes for the password window and later the sign-in). Tell the person: "approve the prompt; then the system's password window appears". The first run does the checks, the snapshot and Node, then enroll prints its **real plan** and a line `./setup.sh install --claude --plan-ok <hash>` and stops (setup exits 1 saying that is expected). Show the person that plan verbatim and ask whether to go ahead; only on their yes run that exact command (background again; another approval, another password). A different plan stops again: show it again. Then read the output as it arrives and relay:
- each `Step n/5` and `Step n/7` line, in one short line each;
- the **GitHub device code box** as soon as it appears: the link and the code, and "open it, sign in with your Saturday-Drive GitHub account, enter the code";
- any `FAIL`, `refused` or `Fix:` line verbatim, then stop and explain the fix. Never retry a refused step by another route.

Exit codes: 0 done; **4** the rack isn't published yet (nothing changed: say a rack admin must publish `config/rack.json` first; `git pull` and `/join-rack` again after); **5** the sudo step needs their terminal (no password window, or sudo needs no password): give them exactly the command setup printed (`cd <clone> && ./setup.sh install`), say they will be asked for their password and to type `yes` at the plan and do the device-code sign-in there, and wait until they say it's done; 3 a safety refusal (explain it, don't work around it); 1 a failure (show the `Fix:`), or the expected plan stop above.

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
