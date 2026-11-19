# Quick Reference Card

## 📦 Installation

```bash
# Using yarn (recommended)
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit

# Using npm
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit
```

**Note**: Set `GITHUB_TOKEN` for private repository access:
```bash
export GITHUB_TOKEN=your_token_here
```

## 🚀 Essential Commands

| Command | What it does |
|---------|-------------|
| `yarn nf-e2e setup` | Initialize project with interactive wizard |
| `yarn nf-e2e start` | Start WordPress environment with configuration |
| `yarn nf-e2e test` | Run all tests |
| `yarn nf-e2e init <addon>` | Create test suite for addon |
| `yarn nf-e2e cleanup` | Clean up environment |
| `yarn nf-e2e update` | Update toolkit to latest version |
| `yarn wp-env start` | Start WordPress environment (basic) |

## 📝 Common Workflows

### First Time Setup (wp-env)

```bash
# 1. Install (choose npm or yarn)
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit
# or
yarn add -D github:Saturday-Drive/nf-e2e-testing-toolkit

# 2. Setup project
yarn nf-e2e setup

# 3. Start WordPress (auto-generates test data)
yarn nf-e2e start

# 4. Run tests
yarn nf-e2e test
```

### First Time Setup (External Environment - Lando/DDEV/Local)

```bash
# 1. Install
yarn add -D github:Saturday-Drive/nf-e2e-testing-toolkit

# 2. Setup with external environment + install test data
yarn nf-e2e setup --skip-wp-env --external-url http://mysite.lndo.site \
  --wp-cli-prefix "lando " --plugins-path /app/wp-content/plugins/ \
  --install-data --non-interactive

# 3. Run tests (no start needed - your environment is running)
yarn nf-e2e test
```

### Creating New Test Suite

```bash
# Initialize test suite
yarn nf-e2e init ninja-forms-my-addon
# or
yarn nf-e2e init ninja-forms-my-addon

# Edit generated files in cypress/e2e/ninja-forms-my-addon/

# Run tests
yarn nf-e2e-test --addon ninja-forms-my-addon
# or
yarn nf-e2e-test --addon ninja-forms-my-addon
```

### Daily Development

```bash
# Start environment (if not running)
yarn nf-e2e-start          # or: yarn nf-e2e-start (with config)
yarn wp-env start          # or: yarn wp-env start (basic)

# Run all tests
yarn nf-e2e-test           # or: yarn nf-e2e-test

# Run specific addon
yarn nf-e2e-test --addon ninja-forms-stripe

# Use different browser
yarn nf-e2e-test --browser firefox

# Start with specific PHP/WP versions
yarn nf-e2e-start --php 8.1 --wp 6.4

# Stop environment
yarn wp-env stop           # or: yarn wp-env stop
```

### Debugging Failed Tests

```bash
# Run tests with video
yarn nf-e2e-test           # or: yarn nf-e2e-test

# Check artifacts
ls cypress/videos/
ls cypress/screenshots/

# View wp-env logs
yarn wp-env logs           # or: yarn wp-env logs

# SSH into container
yarn wp-env run cli bash   # or: yarn wp-env run cli bash
```

### Updating the Toolkit

```bash
# Update to latest version
yarn nf-e2e update

# Update with GitHub token (for private repos)
export GITHUB_TOKEN=your_token_here
yarn nf-e2e update
```

### Cleanup

```bash
# Interactive cleanup
yarn nf-e2e cleanup

# Clean everything
yarn nf-e2e-cleanup --all

# Just stop environment
yarn nf-e2e-cleanup --env

# Just remove repos
yarn nf-e2e-cleanup --repos
```

## 🧪 Test Writing Patterns

### Basic Test Structure

```javascript
describe('My Feature', () => {
  it('should work', () => {
    cy.visit('/wp-admin');
    cy.get('#element').should('exist');
  });
});
```

### Using WP-CLI

```javascript
cy.exec('yarn wp-env run cli wp plugin activate my-plugin', {
  env: process.env
});
```

### Login Pattern

```javascript
beforeEach(() => {
  cy.visit('/wp-admin');
  cy.get('#user_login').type('admin');
  cy.get('#user_pass').type('password');
  cy.get('#wp-submit').click();
});
```

### Form Testing Pattern

```javascript
it('should submit form', () => {
  cy.visit('/my-form-page');
  cy.get('input[name="firstname"]').type('John');
  cy.get('input[name="email"]').type('john@example.com');
  cy.get('.nf-form-submit').click();
  cy.contains('Thank you').should('be.visible');
});
```

## ⚙️ Configuration Files

### .wp-env.json

```json
{
  "phpVersion": "8.2",
  "core": "latest",
  "plugins": [
    "https://downloads.wordpress.org/plugin/ninja-forms.latest.zip",
    "."
  ]
}
```

### cypress.config.js

```javascript
module.exports = {
  e2e: {
    baseUrl: 'http://localhost:8888',
    video: true,
    screenshotOnRunFailure: true
  }
}
```

## 🔧 package.json Scripts

Add these shortcuts to your `package.json`:

```json
{
  "scripts": {
    "e2e:setup": "nf-e2e-setup",
    "e2e:start": "nf-e2e-start",
    "e2e:test": "nf-e2e-test",
    "e2e:init": "nf-e2e init",
    "e2e:clean": "nf-e2e-cleanup --all",
    "env:start": "wp-env start",
    "env:stop": "wp-env stop",
    "env:logs": "wp-env logs"
  }
}
```

Then use with npm or yarn:
```bash
npm run e2e:setup    # or: yarn e2e:setup
npm run e2e:start    # or: yarn e2e:start
npm run e2e:test     # or: yarn e2e:test
npm run env:start    # or: yarn env:start
```

## 🌐 URLs

| Service | URL |
|---------|-----|
| WordPress Admin | http://localhost:8888/wp-admin |
| WordPress Frontend | http://localhost:8888 |
| Test Environment | http://localhost:8889 |
| Admin User | admin / password |

## 📁 Directory Structure

```
your-project/
├── .wp-env.json              # WordPress config
├── cypress.config.js         # Cypress config
├── cypress/
│   ├── e2e/                  # Your test files
│   ├── support/              # Custom commands
│   ├── fixtures/             # Test data
│   ├── videos/               # Test recordings
│   └── screenshots/          # Failure screenshots
```

## 🐛 Troubleshooting Quick Fixes

| Problem | Solution |
|---------|----------|
| wp-env not starting | `docker ps` - check Docker is running |
| Tests timing out | Increase timeouts in cypress.config.js |
| Plugin not found | Add to `plugins` array in .wp-env.json |
| Port already in use | Change port in .wp-env.json |
| Permission denied | `chmod +x bin/*.js scripts/*.sh` |

## 📊 Test Running Options

```bash
# Browser selection
--browser chrome       # Chrome
--browser firefox      # Firefox
--browser electron     # Electron (default)
--browser edge         # Edge

# Test filtering
--addon <name>         # Test specific addon
--skip <list>          # Skip addons (comma-separated)
--add <list>           # Only test these addons
```

## 🎛️ Start Command Options

**Smart Repository Detection:**
The `start` command auto-detects your repository:
- **Ninja Forms Core**: Installs current codebase as NF plugin
- **Ninja Forms Add-on**: Installs latest NF core + current codebase as add-on
- **Other repos**: Installs latest NF core (use `--plugin` for custom)

```bash
# nf-e2e start options
--php <version>        # PHP version (8.2, 8.1, 8.0, 7.4) - default: 8.2
--wp <version>         # WordPress version (latest, 6.4, 6.3) - default: latest
--theme <name>         # WordPress theme - default: twentytwentyfive
--plugin <path>        # Path to local plugin (for non-NF repositories)
--no-frp               # Skip NF E2E Data Generator plugin

# Examples
yarn nf-e2e start --php 8.1 --wp 6.4
yarn nf-e2e start --theme twentytwentythree --no-frp
yarn nf-e2e start --plugin ../my-addon --php 8.0
```

## 🔧 Setup Command Options (External Environments)

```bash
# nf-e2e setup options for external WordPress
--skip-wp-env              # Use external WordPress (not wp-env)
--external-url <url>       # WordPress site URL
--wp-user <username>       # Admin username (default: admin)
--wp-password <password>   # Admin password (default: password)
--wp-cli-prefix <prefix>   # WP-CLI prefix (e.g., "lando ", "ddev ")
--plugins-path <path>      # Path to wp-content/plugins
--install-data             # Install plugin & generate test data

# Examples
yarn nf-e2e setup --skip-wp-env --external-url http://mysite.lndo.site \
  --wp-cli-prefix "lando " --plugins-path /app/wp-content/plugins/ \
  --install-data --non-interactive
```

## 🔑 Environment Variables

```bash
# Set in .env or export
export CYPRESS_BASE_URL=http://localhost:8888
export WP_VERSION=latest
export PHP_VERSION=8.2
export BROWSER=chrome
export GITHUB_TOKEN=your_token
```

## 📚 Documentation Links

- **[Commands Reference](COMMANDS.md)** - Complete CLI reference with all options
- [Full README](../README.md) - Complete documentation
- [Installation Guide](INSTALL.md) - Detailed installation instructions
- [Package Summary](PACKAGE_SUMMARY.md) - Package overview
- [Contributing](CONTRIBUTING.md) - Contribution guidelines
- [Changelog](../CHANGELOG.md) - Version history

## 💡 Pro Tips

1. **Use npm/yarn scripts**: Add shortcuts to package.json for convenience
2. **Keep wp-env running**: Faster test iterations
3. **Use `cy.only()`**: Focus on specific tests during development
4. **Check videos**: Understand failures visually
5. **Use fixtures**: Reuse test data across tests
6. **Parallelize**: Run independent tests concurrently
7. **Choose your tool**: Use npm or yarn consistently throughout your project

## 🆘 Getting Help

- Check [README.md](../README.md) for detailed docs
- See [INSTALL.md](INSTALL.md) for installation issues
- Open issue: https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/issues
- Email: support@ninjaforms.com

---

**Quick Reference v1.0.0** | [Saturday Drive](https://github.com/Saturday-Drive) | [Ninja Forms](https://ninjaforms.com)
