# 🚀 nf-e2e-testing-toolkit - Quick Start Guide

## Installation

```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

**Note:** Set `GITHUB_TOKEN` environment variable for private repository access.

## What Happens Automatically

When you run the install command:

1. ✅ Package downloads from GitHub
2. ✅ Dependencies install automatically
3. ✅ **Postinstall script runs** and copies:
   - `cypress.config.js` to your project root
   - `.wp-env.json` to your project root
   - `cypress/` folder with support files and custom commands

## Usage

### Option 1: Quick Start (Recommended)

```bash
# Start environment with defaults (PHP 8.2, WP latest, twentytwentyfive theme)
yarn nf-e2e start

# Run tests
yarn nf-e2e test
```

### Option 2: Custom Configuration

```bash
# Start with specific versions
yarn nf-e2e start --php 8.1 --wp 6.4 --theme twentytwentythree

# Run tests
yarn nf-e2e test
```

### Option 3: Interactive Setup

```bash
# Interactive prompts for configuration
yarn nf-e2e setup

# Start environment
yarn wp-env start

# Run tests
yarn nf-e2e test
```

## Access Your Environment

Once started:

- **WordPress**: http://localhost:8888
- **Admin**: http://localhost:8888/wp-admin
- **Username**: `admin`
- **Password**: `password`

## Cleanup

```bash
# Stop and clean everything
yarn nf-e2e cleanup --all

# Or just stop the environment
yarn nf-e2e cleanup --env
```

## What's Included

✅ **Ninja Forms** (latest from WordPress.org)
✅ **NF E2E Data Generator** (built-in test data plugin)
✅ **Test data** (automatically generated forms, submissions, and fixtures)
✅ **WordPress theme** (your choice)
✅ **Cypress** (pre-configured with custom commands)
✅ **WP-CLI** (available via `yarn wp-env run cli wp ...`)

## Available Commands

| Command | Description |
|---------|-------------|
| `yarn nf-e2e start` | Start WordPress environment with config |
| `yarn nf-e2e setup` | Interactive setup |
| `yarn nf-e2e test` | Run Cypress tests |
| `yarn nf-e2e cleanup` | Clean up environment |
| `yarn nf-e2e init <addon>` | Initialize test suite for addon |

## Common Workflows

### Testing a Local Addon

```bash
# In your addon directory
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit

# Start environment with your addon
yarn nf-e2e start --plugin .

# Run tests
yarn nf-e2e test
```

### Testing with Specific PHP/WP Versions

```bash
# Test compatibility with PHP 8.0 and WP 6.3
yarn nf-e2e start --php 8.0 --wp 6.3

yarn nf-e2e test
```

### Skip Data Generator Plugin

```bash
# If you don't need the NF E2E Data Generator
yarn nf-e2e start --no-frp
```

## Troubleshooting

### Port Already in Use

If port 8888 is busy:

```bash
# Stop existing wp-env
yarn nf-e2e cleanup --env

# Or manually
yarn wp-env stop
```

### Reset Everything

```bash
# Full cleanup
yarn nf-e2e cleanup --all

# Fresh start
yarn nf-e2e start
```

---

**Need Help?** Check the full documentation:
- [INSTALLATION_REPORT.md](./docs/INSTALLATION_REPORT.md) - Complete setup details
- [GITHUB_AUTH_GUIDE.md](./docs/GITHUB_AUTH_GUIDE.md) - Authentication setup
- [GitHub Repo](https://github.com/Saturday-Drive/nf-e2e-testing-toolkit)
