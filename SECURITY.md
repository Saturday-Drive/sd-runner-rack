# Security

Security comes first in this project. Read [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) before changing anything under `agent`, `isolation` or `broker`.

## Reporting a problem

**Don't open an issue for a security problem**, even though the repo is private. Message the maintainers directly instead. If you think a rack machine or the broker is compromised right now:

1. Pause the affected machine: `./setup.sh pause` (or `sudo sdrr-setup pause`), or unplug it from the network.
2. Tell a maintainer, who can revoke the machine with the broker. If needed, an org admin can remove every repo from the `sd-runner-rack` runner group, which stops the whole rack.

## Rules for contributors

- Never commit keys, tokens or `.pem` files. The GitHub App key lives only in the broker's secret store.
- Changes to isolation rules need a passing `sdrr isolate --test` on every affected OS, with the output in the PR.
- Pin third-party GitHub Actions to full commit SHAs.
- Don't add anything that scans or provisions automatically. Rule 6: every scan and every enrollment starts with a person, on the machine being set up: typing `./setup.sh`, or approving each step of `./setup.sh --claude` in an attended Claude Code session there and typing the sudo password themselves. Never from another computer, never headless, CI or bypass mode, never a NOPASSWD rule. See [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md#rule-6-setup-from-an-attended-claude-code-session).
