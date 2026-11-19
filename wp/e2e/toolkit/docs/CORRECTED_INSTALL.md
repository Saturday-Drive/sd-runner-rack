# ✅ Corrected Installation Instructions

## The Issue

The initial installation command was incorrect. Yarn requires the full package name with scope when installing from GitHub.

## ❌ Incorrect Command
```bash
yarn add -D github:Saturday-Drive/nf-e2e-testing-toolkit
```

**Error**: `The github:Saturday-Drive/nf-e2e-testing-toolkit string didn't match the required format (package-name@range)`

## ✅ Correct Commands

### Using Yarn (Recommended)
```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

### Using npm
```bash
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit
```

---

## Why the Full Format?

Yarn requires the format: `package-name@source` when installing from GitHub.

- **Package name**: `@ninja-forms/e2e-testing-toolkit` (from package.json)
- **Source**: `github:Saturday-Drive/nf-e2e-testing-toolkit`
- **Combined**: `@ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit`

npm is more lenient and doesn't require the package name prefix for GitHub sources.

---

## Complete Installation & Usage

### 1. Install Package

```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

**What happens automatically:**
- Package downloads from GitHub
- Dependencies install
- Postinstall script runs
- Config files copied to your project:
  - `cypress.config.js`
  - `.wp-env.json`
  - `cypress/` directory with support files

### 2. Start WordPress Environment

```bash
# Start with defaults (PHP 8.2, WP latest, twentytwentyfour)
yarn nf-e2e start

# Or with specific versions
yarn nf-e2e start --php 8.1 --wp 6.4 --theme twentytwentythree
```

**What happens:**
- Updates `.wp-env.json` with your versions
- Downloads Ninja Forms from WordPress.org
- Downloads Failure Reproduction Plugin (latest release from GitHub)
- Starts wp-env
- Activates all plugins
- Generates FRP test data
- Shows access URLs

### 3. Access WordPress

- **URL**: http://localhost:8888
- **Admin**: http://localhost:8888/wp-admin
- **Username**: `admin`
- **Password**: `password`

### 4. Run Tests

```bash
yarn nf-e2e test
```

### 5. Cleanup

```bash
yarn nf-e2e cleanup --all
```

---

## Available Commands

| Command | Description |
|---------|-------------|
| `yarn nf-e2e setup` | Interactive configuration setup |
| `yarn nf-e2e start` | Start WordPress environment |
| `yarn nf-e2e test` | Run Cypress E2E tests |
| `yarn nf-e2e cleanup` | Clean up environment |
| `yarn nf-e2e init <addon>` | Initialize addon test suite |

### Start Command Options

```bash
yarn nf-e2e start [options]

Options:
  --php <version>      PHP version (8.3, 8.2, 8.1, 8.0, 7.4) [default: 8.2]
  --wp <version>       WordPress version (latest, 6.4, 6.3, etc.) [default: latest]
  --theme <name>       WordPress theme [default: twentytwentyfour]
  --plugin <path>      Path to local plugin to test
  --no-frp             Skip Failure Reproduction Plugin installation
```

---

## Examples

### Test Your Addon

```bash
# In your addon directory
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit

# Start environment with your addon
yarn nf-e2e start --plugin .

# Run tests
yarn nf-e2e test
```

### Test with Specific PHP/WP Versions

```bash
# Test PHP 8.0 compatibility with WordPress 6.3
yarn nf-e2e start --php 8.0 --wp 6.3

yarn nf-e2e test
```

### Skip FRP Installation

```bash
# If you don't need Failure Reproduction Plugin
yarn nf-e2e start --no-frp
```

---

## Troubleshooting

### Installation Error

If you see:
```
The github:Saturday-Drive/nf-e2e-testing-toolkit string didn't match the required format
```

**Solution**: Use the full package name:
```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

### Port Already in Use

If port 8888 is busy:
```bash
yarn nf-e2e cleanup --env
yarn nf-e2e start
```

### Reset Everything

```bash
yarn nf-e2e cleanup --all
yarn nf-e2e start
```

---

## What's Included

When you run `yarn nf-e2e start`:

✅ **Ninja Forms** (latest from WordPress.org)
✅ **Failure Reproduction Plugin** (latest release from GitHub, excluding documentation)
✅ **Test Data** (automatically generated via FRP)
✅ **WordPress Theme** (your choice)
✅ **Cypress** (pre-configured with custom commands)
✅ **WP-CLI** (available via `yarn wp-env run cli wp ...`)

---

## Documentation

- **[INSTALLATION_REPORT.md](INSTALLATION_REPORT.md)** - Complete technical details
- **[QUICK_START.md](QUICK_START.md)** - Quick reference guide
- **[IMPLEMENTATION_SUMMARY.md](IMPLEMENTATION_SUMMARY.md)** - Implementation details

---

**Package Version**: 1.0.0
**Status**: ✅ Ready for Production
