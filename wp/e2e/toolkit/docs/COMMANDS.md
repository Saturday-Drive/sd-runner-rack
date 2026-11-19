# nf-e2e-testing-toolkit Commands Reference

Complete reference for all available commands in the Ninja Forms E2E Testing Toolkit.

## Table of Contents

### CLI Commands
- [setup](#setup) - Set up E2E testing in the current project
- [start](#start) - Start WordPress environment with configuration
- [test](#test) - Run E2E tests
- [cleanup](#cleanup) - Clean up test environment
- [init](#init) - Initialize a new test suite for an addon
- [update](#update) - Update the toolkit to the latest version

### Cypress Commands
- [Cypress Commands Reference](#cypress-commands-reference) - Custom Cypress commands for testing

### WP-CLI Commands
- [WP-CLI Commands (Data Generator)](#wp-cli-commands-data-generator) - Install and generate test data

---

## setup

Set up E2E testing in the current project. Automatically detects repository type (core, addon, or external) and configures accordingly.

### Usage

```bash
# Interactive mode (asks for configuration)
nf-e2e setup

# Non-interactive mode with all options
nf-e2e setup --php 8.2 --wp latest --theme twentytwentyfive --non-interactive

# Skip wp-env (use external WordPress environment)
nf-e2e setup --skip-wp-env --external-url http://localhost:8888

# Without NF E2E Data Generator plugin
nf-e2e setup --no-frp
```

### Options

| Option | Alias | Description | Default |
|--------|-------|-------------|---------|
| `--dir <directory>` | `-d` | Target directory | Current directory |
| `--skip-wp-env` | | Skip wp-env installation (use external WordPress) | `false` |
| `--external-url <url>` | | WordPress site URL (required with --skip-wp-env) | - |
| `--wp-user <username>` | | WordPress admin username (with --skip-wp-env) | `admin` |
| `--wp-password <password>` | | WordPress admin password (with --skip-wp-env) | `password` |
| `--wp-cli-prefix <prefix>` | | WP-CLI command prefix (e.g., "lando " or "ddev ") | - |
| `--plugins-path <path>` | | Absolute path to wp-content/plugins directory | - |
| `--php <version>` | | PHP version (8.3, 8.2, 8.1, 8.0, 7.4) | `8.2` |
| `--wp <version>` | | WordPress version (latest, 6.4, 6.3, etc.) | `latest` |
| `--theme <name>` | | WordPress theme | `twentytwentyfive` |
| `--frp` | | Include NF E2E Data Generator plugin | `true` |
| `--no-frp` | | Skip NF E2E Data Generator plugin | `false` |
| `--install-data` | | Install plugin and generate test data (with --skip-wp-env) | `false` |
| `--non-interactive` | | Run without prompts | `false` |

### Examples

```bash
# Setup with PHP 8.3 and WordPress 6.4
nf-e2e setup --php 8.3 --wp 6.4

# Setup with custom theme
nf-e2e setup --theme twentytwentyfour

# Setup for external WordPress (Lando, DDEV, etc.)
nf-e2e setup --skip-wp-env --external-url http://myproject.lndo.site

# External environment with automatic test data installation (Lando example)
nf-e2e setup --skip-wp-env --external-url http://myproject.lndo.site \
  --wp-cli-prefix "lando " --plugins-path /app/wp-content/plugins/ \
  --install-data --non-interactive

# External environment with DDEV
nf-e2e setup --skip-wp-env --external-url https://myproject.ddev.site \
  --wp-cli-prefix "ddev " --plugins-path /var/www/html/wp-content/plugins/ \
  --install-data --non-interactive

# CI/automated setup
nf-e2e setup --non-interactive --php 8.2 --wp latest
```

### One-line Complete Setup

```bash
# wp-env environment (default)
nf-e2e setup --php 8.2 --wp latest --theme twentytwentyfive --frp --non-interactive

# External environment with test data
nf-e2e setup --skip-wp-env --external-url http://mysite.lndo.site --wp-cli-prefix "lando " --plugins-path /app/wp-content/plugins/ --install-data --non-interactive
```

---

## start

Start WordPress environment with wp-env. Automatically assigns unique ports per project, detects running environments, and updates Cypress configuration.

### Smart Features

**Environment Detection:**
- Detects if wp-env is already running for your project (by directory hash)
- With `--no-clean`: Reuses existing environment and detected ports
- Without `--no-clean` (default): Stops and cleans before starting fresh
- Supports multiple wp-env instances from different projects simultaneously

**Automatic Port Assignment:**
- Unique ports per project based on directory hash (MD5)
- Development port: `8888 + offset`
- Tests port: `8889 + offset`
- Automatically updates `.wp-env.json` and `cypress.config.js`

### Usage

```bash
# Start with existing configuration (clean start)
nf-e2e start

# Start with custom PHP/WordPress version
nf-e2e start --php 8.3 --wp 6.4

# Start without cleaning (reuse existing data and containers)
nf-e2e start --no-clean

# Start without data generator plugin
nf-e2e start --no-frp
```

### Options

| Option | Description | Default |
|--------|-------------|---------|
| `--php <version>` | PHP version (8.3, 8.2, 8.1, 8.0, 7.4) | From setup config |
| `--wp <version>` | WordPress version (latest, 6.4, etc.) | From setup config |
| `--theme <name>` | WordPress theme | From setup config |
| `--plugin <path>` | Path to local plugin to test | - |
| `--no-frp` | Skip NF E2E Data Generator plugin | `false` |
| `--no-clean` | Skip cleanup (keep existing environment) | `false` |

### Examples

```bash
# Start with clean environment (default)
nf-e2e start

# Start and keep existing data (detects running environment)
nf-e2e start --no-clean

# Start with different PHP version
nf-e2e start --php 8.1

# Start with custom plugin
nf-e2e start --plugin /path/to/my-plugin

# Start without data generator for faster startup
nf-e2e start --no-frp
```

### One-line Complete Start

```bash
nf-e2e start --php 8.2 --wp latest --theme twentytwentyfive --no-clean
```

### Environment Detection Example

```bash
# First start in project A (gets port 8962)
cd /apps/advanced-datepicker
nf-e2e start
# → Environment running on port 8962

# Start in project B (gets different port 8888)
cd /apps/ninja-forms-core
nf-e2e start
# → Environment running on port 8888

# Back to project A - reuse existing
cd /apps/advanced-datepicker
nf-e2e start --no-clean
# → ✓ Environment already running on port 8962
# → Detected running containers: 3
# → ✓ Using existing running environment
```

---

## test

Run E2E tests using Cypress. Supports both CI (headless) and interactive modes.

### Usage

```bash
# Run all tests in CI mode (headless)
nf-e2e test

# Run tests in interactive mode
nf-e2e test --open

# Test a specific addon
nf-e2e test --addon ninja-forms-stripe

# Run tests with specific browser
nf-e2e test --browser chrome
```

### Options

| Option | Alias | Description | Default |
|--------|-------|-------------|---------|
| `--addon <name>` | `-a` | Test a specific addon | All tests |
| `--browser <browser>` | `-b` | Browser (chrome, chromium, edge, electron, firefox) | `electron` (CI), `chrome` (interactive) |
| `--skip <addons>` | | Comma-separated list of addons to skip | - |
| `--add <addons>` | | Comma-separated list of addons to test | - |
| `--open` | | Open Cypress interactive UI (headed mode) | `false` |
| `--headed` | | Run in headed mode (alias for --open) | `false` |

### Supported Browsers

- `chrome` - Google Chrome
- `chromium` - Chromium browser
- `edge` - Microsoft Edge
- `electron` - Electron (default for CI, built into Cypress)
- `firefox` - Mozilla Firefox

### Examples

```bash
# Run all tests headless (CI mode)
nf-e2e test

# Run tests in Chrome browser (headless)
nf-e2e test --browser chrome

# Open interactive Cypress UI
nf-e2e test --open

# Open interactive UI with Firefox
nf-e2e test --open --browser firefox

# Test specific addon
nf-e2e test --addon ninja-forms-paypal

# Test specific addon in interactive mode
nf-e2e test --addon ninja-forms-stripe --open

# Skip certain addons
nf-e2e test --skip ninja-forms-stripe,ninja-forms-paypal

# Test only specific addons
nf-e2e test --add ninja-forms-uploads,ninja-forms-pdf
```

### One-line Test Execution

```bash
# CI mode with Chrome
nf-e2e test --browser chrome

# Interactive mode with specific addon
nf-e2e test --addon ninja-forms-stripe --open --browser chrome

# Headless test with addon filtering
nf-e2e test --browser electron --skip ninja-forms-legacy,ninja-forms-old
```

---

## cleanup

Clean up test environment, artifacts, cached data, and optionally destroy the WordPress environment completely.

### Usage

```bash
# Interactive cleanup (asks what to clean)
nf-e2e cleanup

# Clean specific items
nf-e2e cleanup --env
nf-e2e cleanup --destroy
nf-e2e cleanup --repos
nf-e2e cleanup --all

# Destroy and clean everything
nf-e2e cleanup --destroy --all
```

### Options

| Option | Description |
|--------|-------------|
| `--repos` | Clean up cloned repositories |
| `--env` | Stop WordPress environment (keeps volumes/data) |
| `--destroy` | Destroy WordPress environment (removes containers, volumes, data, and cache) |
| `--artifacts` | Remove Cypress artifacts (videos, screenshots) |
| `--results` | Remove test results |
| `--cache` | Remove downloaded plugins cache |
| `--all` | Clean up everything (except destroy - use `--destroy` explicitly) |

### Interactive Cleanup Items

When run without options, cleanup prompts for:
- WordPress environment (stop wp-env)
- **Destroy environment** (stop + remove containers/volumes)
- Cloned repositories
- Cypress artifacts (videos, screenshots)
- Test results
- Downloaded plugins cache

### Examples

```bash
# Interactive mode
nf-e2e cleanup

# Stop WordPress environment (keeps data)
nf-e2e cleanup --env

# Completely destroy environment (removes everything)
nf-e2e cleanup --destroy

# Remove cloned repositories
nf-e2e cleanup --repos

# Clean artifacts and results
nf-e2e cleanup --artifacts --results

# Clean everything but keep containers
nf-e2e cleanup --all

# Destroy environment and clean everything
nf-e2e cleanup --destroy --all
```

### One-line Complete Cleanup

```bash
# Clean everything (stops containers, keeps volumes)
nf-e2e cleanup --all

# Destroy everything (complete reset)
nf-e2e cleanup --destroy --all
```

### What Gets Cleaned

| Item | Location | Description |
|------|----------|-------------|
| Stop Environment (`--env`) | Docker containers | Stops wp-env containers (keeps volumes) |
| Destroy Environment (`--destroy`) | Docker containers + volumes | Removes containers, volumes, databases, and wp-env cache |
| Repositories | `addon-cypress-tests/` | Cloned addon repositories |
| Artifacts | `cypress-artifacts/`, `cypress/videos/`, `cypress/screenshots/` | Test artifacts |
| Results | `test-results.txt` | Test results file |
| Cache | `.nf-e2e-cache/` | Downloaded plugins and releases |

### `--env` vs `--destroy`

Understanding the difference:

| Feature | `--env` | `--destroy` |
|---------|---------|-------------|
| Stops containers | ✅ | ✅ |
| Removes containers | ❌ | ✅ |
| Removes volumes | ❌ | ✅ |
| Removes databases | ❌ | ✅ |
| Removes wp-env cache | ❌ | ✅ |
| Next start | Fast (reuses data) | Fresh install |
| Use case | Quick restart | Complete reset |

**Use `--env` when:** You want to stop WordPress temporarily and restart quickly later

**Use `--destroy` when:** You want a completely fresh environment or need to fix permission/corruption issues

---

## init

Initialize a new test suite for an addon. Creates test files, fixtures, and directory structure.

### Usage

```bash
nf-e2e init <addon-name>
```

### Arguments

| Argument | Description | Required |
|----------|-------------|----------|
| `<addon-name>` | Name of the addon | Yes |

### Interactive Prompts

1. **Plugin slug** - Slug for plugin activation (default: addon-name)
2. **Before-test setup** - Include setup file for plugin activation
3. **Test types** - Select test types to create:
   - Form submission test
   - Settings/configuration test
   - Integration test
   - Custom test

### Examples

```bash
# Initialize test suite for Stripe addon
nf-e2e init ninja-forms-stripe

# Initialize test suite for custom addon
nf-e2e init my-custom-addon
```

### Generated Structure

```
cypress/
├── e2e/
│   └── {addon-name}/
│       ├── 00-before-test.test.js    # Plugin activation
│       ├── 01-form-submission.test.js # Form tests
│       ├── 02-settings.test.js        # Settings tests
│       ├── 03-integration.test.js     # Integration tests
│       └── 04-custom.test.js          # Custom tests
└── fixtures/
    └── {addon-name}/
        └── example.json               # Example fixture
```

### One-line Init (Non-interactive)

Init command requires interactive input, but you can pipe answers:

```bash
echo -e "\nninja-forms-stripe\ny\n" | nf-e2e init ninja-forms-stripe
```

---

## update

Update nf-e2e-testing-toolkit to the latest version. Supports npm, yarn, and pnpm.

### Usage

```bash
# Update in current directory
nf-e2e update

# Update in specific directory
nf-e2e update --dir /path/to/project
```

### Options

| Option | Alias | Description | Default |
|--------|-------|-------------|---------|
| `--dir <directory>` | `-d` | Target directory | Current directory |

### Examples

```bash
# Update toolkit
nf-e2e update

# Update in specific directory
nf-e2e update --dir ~/projects/ninja-forms

# Update with GITHUB_TOKEN for private repo
GITHUB_TOKEN=ghp_xxx nf-e2e update
```

### One-line Update

```bash
nf-e2e update
```

### Authentication for Private Repositories

If installed from a private GitHub repository, set `GITHUB_TOKEN`:

```bash
export GITHUB_TOKEN=your_token_here
nf-e2e update
```

### Installation Sources

| Source | Example | Update Method |
|--------|---------|---------------|
| yarn registry | `yarn add nf-e2e-testing-toolkit` | `yarn upgrade` |
| GitHub | `yarn add github:Saturday-Drive/nf-e2e-testing-toolkit` | `yarn upgrade` |
| Local | `yarn add file:../nf-e2e-testing-toolkit` | Manual (not auto-updated) |

---

## Common Workflows

### Complete Setup and Test Flow (wp-env)

```bash
# 1. Setup project
nf-e2e setup --php 8.2 --wp latest --theme twentytwentyfive --non-interactive

# 2. Start WordPress (automatically generates test data)
nf-e2e start

# 3. Run tests
nf-e2e test --browser chrome

# 4. Cleanup
nf-e2e cleanup --all
```

### Complete Setup and Test Flow (External Environment)

```bash
# 1. Setup project with external WordPress and install test data
nf-e2e setup --skip-wp-env --external-url http://mysite.lndo.site \
  --wp-cli-prefix "lando " --plugins-path /app/wp-content/plugins/ \
  --install-data --non-interactive

# 2. (No start needed - your environment is already running)

# 3. Run tests
nf-e2e test --browser chrome

# 4. Cleanup (artifacts only - doesn't affect external environment)
nf-e2e cleanup --artifacts --results
```

### Quick Start (One Command Per Line)

```bash
# Setup
nf-e2e setup --php 8.2 --wp latest --non-interactive

# Start
nf-e2e start

# Test
nf-e2e test

# Cleanup
nf-e2e cleanup --all
```

### Development Workflow

```bash
# Start environment (keep data between runs)
nf-e2e start --no-clean

# Run tests interactively
nf-e2e test --open --browser chrome

# Test specific addon while developing
nf-e2e test --addon my-addon --open

# When done, cleanup
nf-e2e cleanup --env
```

### CI/GitHub Actions Workflow

```bash
# Setup (non-interactive)
nf-e2e setup --php 8.2 --wp latest --theme twentytwentyfive --non-interactive --no-frp

# Start (clean environment)
nf-e2e start

# Run tests (headless)
nf-e2e test --browser electron

# Cleanup
nf-e2e cleanup --all
```

---

## Environment Variables

| Variable | Description | Used By |
|----------|-------------|---------|
| `GITHUB_TOKEN` | GitHub personal access token | `setup`, `start`, `update` |
| `CI` | CI environment indicator | All commands |
| `BROWSER` | Browser for tests | `test` |
| `CYPRESS_BASE_URL` | Override base URL | `test` |

### Examples

```bash
# Set GitHub token for private repos
export GITHUB_TOKEN=ghp_xxxxxxxxxxxxx

# Run in CI mode
CI=true nf-e2e test

# Override base URL
CYPRESS_BASE_URL=http://custom.test nf-e2e test
```

---

## Troubleshooting

### Port Issues

If wp-env fails to start due to port conflicts:

```bash
# Check what's using the port
lsof -i :8888

# The start command automatically assigns unique ports per project
# Ports are calculated based on project directory hash
```

### Permission Issues

```bash
# Fix cache permissions
sudo rm -rf .nf-e2e-cache
sudo rm -rf ~/.wp-env

# Then restart
nf-e2e start
```

### WordPress Not Running

```bash
# Check status
docker ps

# View logs
yarn wp-env logs

# Restart environment
nf-e2e cleanup --env
nf-e2e start
```

### Test Failures

```bash
# Run with verbose output
DEBUG=cypress:* nf-e2e test

# Open interactive mode for debugging
nf-e2e test --open

# Check WordPress is accessible
curl http://localhost:8888
```

---

## Cypress Commands Reference

The toolkit provides custom Cypress commands for testing Ninja Forms. These are available in your test files automatically.

### Authentication & Navigation

| Command | Description |
|---------|-------------|
| `cy.login(user, pass)` | Login to WordPress admin |
| `cy.activatePlugin(slug)` | Activate a WordPress plugin |
| `cy.visitPluginPage(slug)` | Visit a plugin's admin page |
| `cy.visitPostEditPage(postId)` | Visit the post editor |
| `cy.visitSubmissionsPage(formId)` | Visit Ninja Forms submissions page |
| `cy.visitTestPage(testName)` | Visit auto-generated test page |

### Form & Data Management

| Command | Description |
|---------|-------------|
| `cy.generateTestData(collection)` | Generate all test data for a collection |
| `cy.generateSingleTest(collection, testId)` | Generate a single test fixture |
| `cy.createFormFromFixture(collection, testId)` | Create form via HTTP request |
| `cy.createFormWithKey(title, key, fields)` | Create form with specific key |
| `cy.getFormIdByTestName(testName)` | Get form ID from test name |
| `cy.getFormIdByKey(formKey)` | Get form ID from form key setting |

### Submissions Table Block

| Command | Description |
|---------|-------------|
| `cy.createSubmissionsTablePage(slug, formId, title)` | Create page with submissions table block |
| `cy.task('rotateSecret')` | Rotate token secret for security testing |

### Cleanup

| Command | Description |
|---------|-------------|
| `cy.cleanupForms()` | Delete all forms, submissions, and pages |
| `cy.cleanupSubmissions()` | Delete only submissions |

### Utilities

| Command | Description |
|---------|-------------|
| `cy.installAddon(slug)` | Install addon from WordPress.org |
| `cy.clearModal(selector)` | Clear modal dialogs |
| `cy.ensureDataGeneratorCommand()` | Ensure data generator is available |

---

## WP-CLI Commands (Data Generator)

The NF E2E Data Generator plugin provides WP-CLI commands for managing test data. These are available inside the WordPress environment.

### WP-CLI Prefix by Environment

The command prefix depends on your environment configuration (set during `nf-e2e setup`):

| Environment | Prefix | Example Command |
|-------------|--------|-----------------|
| **wp-env** (default) | `yarn wp-env run cli wp` | `yarn wp-env run cli wp nf-e2e generate ninja-forms` |
| **Lando** | `lando wp` | `lando wp nf-e2e generate ninja-forms` |
| **DDEV** | `ddev wp` | `ddev wp nf-e2e generate ninja-forms` |
| **Local/Valet** | `wp` | `wp nf-e2e generate ninja-forms` |

The examples below use **wp-env** format. Replace the prefix based on your environment.

### Sync Test Data Configuration

Download/update test data from the [nf-e2e-test-data](https://github.com/Saturday-Drive/nf-e2e-test-data) repository.

```bash
# wp-env environment (requires GITHUB_TOKEN)
yarn wp-env run cli wp nf-e2e sync_config

# Lando environment
lando wp nf-e2e sync_config

# Force re-download even if files exist
yarn wp-env run cli wp nf-e2e sync_config --force

# With explicit token (alternative to env var)
yarn wp-env run cli wp nf-e2e sync_config --token=ghp_xxxx
```

**Note:** Test data is automatically synced during `nf-e2e start`. Use this command only if you need to manually update test data.

### Generate Test Data

Generate forms, submissions, and test pages from collection fixtures.

```bash
# Generate all test data for a collection (wp-env)
yarn wp-env run cli wp nf-e2e generate ninja-forms
yarn wp-env run cli wp nf-e2e generate stripe
yarn wp-env run cli wp nf-e2e generate post-creation

# Same commands for Lando
lando wp nf-e2e generate ninja-forms
lando wp nf-e2e generate stripe

# Generate using JSON collection file
yarn wp-env run cli wp nf-e2e generate_by_json pdf-submissions

# Generate a single test fixture
yarn wp-env run cli wp nf-e2e generate_data ninja-forms 1-admin-labels-not-displaying.json
yarn wp-env run cli wp nf-e2e generate_data post-creation 97-post-creation.json --type=json
```

### Available Collections

| Collection | Description |
|------------|-------------|
| `ninja-forms` | Core Ninja Forms tests |
| `stripe` | Stripe payment integration |
| `post-creation` | Post Creation add-on |
| `pdf-submissions` | PDF Submissions add-on |
| `paypal-express` | PayPal Express integration |
| `uploads` | File Uploads add-on |
| `civi-crm` | CiviCRM integration |

---

## Version Information

Check toolkit version:

```bash
yarn list nf-e2e-testing-toolkit
```

---

## Additional Resources

- [Installation Guide](INSTALL.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Package Documentation](README.md)

---

## Quick Reference Card

### One-line Commands for Copy-Paste

```bash
# Complete setup and test (wp-env)
nf-e2e setup --php 8.2 --wp latest --theme twentytwentyfive --non-interactive && nf-e2e start && nf-e2e test

# CI mode (wp-env)
nf-e2e setup --non-interactive --php 8.2 --wp latest && nf-e2e start && nf-e2e test --browser electron

# External environment setup with test data (Lando)
nf-e2e setup --skip-wp-env --external-url http://mysite.lndo.site --wp-cli-prefix "lando " --plugins-path /app/wp-content/plugins/ --install-data --non-interactive

# External environment setup with test data (DDEV)
nf-e2e setup --skip-wp-env --external-url https://mysite.ddev.site --wp-cli-prefix "ddev " --plugins-path /var/www/html/wp-content/plugins/ --install-data --non-interactive

# Development mode
nf-e2e start --no-clean && nf-e2e test --open --browser chrome

# Full cleanup
nf-e2e cleanup --all

# Update toolkit
nf-e2e update

# Initialize new addon tests
nf-e2e init my-addon-name
```
