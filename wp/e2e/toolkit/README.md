# Ninja Forms E2E Testing Toolkit

> Centralized E2E testing toolkit for Ninja Forms and add-ons with WP-env and Cypress

[![License: GPL v2](https://img.shields.io/badge/License-GPL%20v2-blue.svg)](https://www.gnu.org/licenses/gpl-2.0)
[![Node Version](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org/)

## 🚀 Features

- **Smart Repository Detection** - Automatically detects Ninja Forms core vs add-ons and installs appropriate plugins
- **Dynamic Port Assignment** - Run multiple WordPress environments simultaneously without port conflicts
- **Pristine Environment** - Automatic cleanup before start ensures consistent, reproducible environments
- **Pre-configured Cypress setup** for WordPress/Ninja Forms testing with automatic port detection
- **Enhanced Cypress Plugins** - Includes axe-core for accessibility testing, real events simulation, iframe support, tab navigation, and fail-fast capabilities
- **WP-env integration** for local WordPress environment
- **CLI tools** for easy test management
- **Shared configuration** across all Ninja Forms repositories
- **Custom Cypress commands** for WordPress admin tasks
- **NF E2E Data Generator** for test data fixtures (forms, submissions, uploads)
- **GitHub Actions ready** with caching and artifact support

## 📦 Installation

### From GitHub (Recommended)

```bash
# Using yarn (recommended)
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit

# Alternative syntax
yarn add -D github:Saturday-Drive/nf-e2e-testing-toolkit
```

### Private Repository Access

If the repository is private, use a Personal Access Token (PAT):

**Get Token:** Find `nf-e2e-toolkit-access` in 1Password, or create a new token at https://github.com/settings/tokens with `repo` scope

**Set environment variable:**
```bash
# macOS/Linux
export GITHUB_TOKEN=ghp_your_token_here

# Windows PowerShell
$env:GITHUB_TOKEN="ghp_your_token_here"
```

**Install:**
```bash
yarn add -D github:Saturday-Drive/nf-e2e-testing-toolkit
```

**⚠️ Important:** Keep the `GITHUB_TOKEN` environment variable set when running `nf-e2e start` to enable automatic download of test data from the [nf-e2e-test-data](https://github.com/Saturday-Drive/nf-e2e-test-data) repository.

**For GitHub Actions:**
```yaml
- name: Install dependencies
  run: yarn install --frozen-lockfile
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}

- name: Start WordPress environment
  run: yarn nf-e2e start
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}  # Required for test data sync
```

### From Local Path

```bash
# Using yarn
yarn add -D /path/to/nf-e2e-testing-toolkit

# Alternative syntax
yarn add -D /path/to/nf-e2e-testing-toolkit
```

## 🎯 Quick Start

### 1. Initialize Your Project

```bash
yarn nf-e2e-setup
```

This will:
- Create `cypress.config.js` with Ninja Forms defaults
- Generate `.wp-env.json` with WordPress configuration
- Set up Cypress directory structure
- Create example test files

### 2. Start WordPress Environment

```bash
# Quick start with defaults
yarn nf-e2e start

# Or use wp-env directly
yarn wp-env start

# Or customize your environment
yarn nf-e2e start --php 8.1 --wp 6.4
```

### 3. Run Tests

```bash
# Run all tests
yarn nf-e2e test

# Run tests for specific addon
yarn nf-e2e test --addon ninja-forms-stripe

# Use different browser
yarn nf-e2e test --browser firefox
```

### 4. Create New Test Suite

```bash
yarn nf-e2e init ninja-forms-my-addon
```

## 🎯 Smart Repository Detection

The toolkit automatically detects your repository type and configures the WordPress environment accordingly:

### Ninja Forms Core Repository
When running `nf-e2e start` in the Ninja Forms core repository:
- ✅ Installs **current codebase** as the Ninja Forms plugin
- ❌ Does NOT install Ninja Forms from WordPress.org
- Perfect for testing core changes before release

**Detection criteria:**
- `package.json` name is `"ninja-forms"`
- Repository URL contains `Saturday-Drive/ninja-forms`

### Ninja Forms Add-on Repository
When running `nf-e2e start` in an add-on repository (e.g., ninja-forms-stripe):
- ✅ Installs **latest Ninja Forms core** from WordPress.org
- ✅ Installs **current codebase** as the add-on plugin
- Perfect for testing add-ons against stable Ninja Forms

**Detection criteria:**
- `package.json` name starts with `"ninja-forms-"` or `"@ninja-forms/"`
- Repository URL contains `Saturday-Drive/ninja-forms-`

### Other Repositories
When running in any other repository:
- ✅ Installs **latest Ninja Forms core** from WordPress.org
- Use `--plugin <path>` to specify your own plugin to test

## 📖 Documentation

- **[Commands Reference](docs/COMMANDS.md)** - Complete command-line reference with all options and examples
- **[Quick Reference](docs/QUICK_REFERENCE.md)** - Command cheat sheet and common workflows
- **[Installation Guide](docs/INSTALL.md)** - Detailed installation instructions for all scenarios
- **[Package Summary](docs/PACKAGE_SUMMARY.md)** - Complete package overview and features
- **[Contributing Guide](docs/CONTRIBUTING.md)** - How to contribute to this project
- **[Changelog](CHANGELOG.md)** - Version history and release notes

## 📚 CLI Commands

### `nf-e2e setup`

Initialize E2E testing in your project. Automatically detects repository type and configures accordingly.

```bash
yarn nf-e2e setup [options]

Options:
  -d, --dir <directory>     Target directory (default: current directory)
  --skip-wp-env             Skip wp-env installation (use external WordPress environment)
  --external-url <url>      WordPress site URL (required when --skip-wp-env is used)
  --wp-user <username>      WordPress admin username (used when --skip-wp-env is set)
  --wp-password <password>  WordPress admin password (used when --skip-wp-env is set)
  --wp-cli-prefix <prefix>  WP-CLI command prefix (e.g., "lando " or "ddev ")
  --plugins-path <path>     Absolute path to wp-content/plugins directory
  --php <version>           PHP version (e.g., 8.2, 8.1, 8.0, 7.4)
  --wp <version>            WordPress version (e.g., latest, 6.4, 6.3)
  --theme <name>            WordPress theme (e.g., twentytwentyfive)
  --frp                     Include NF E2E Data Generator plugin (default: true)
  --no-frp                  Skip NF E2E Data Generator plugin
  --install-data            Install plugin and generate test data (for external environments)
  --non-interactive         Run without prompts (use defaults or provided options)
```

**Examples:**
```bash
# Interactive setup (default)
yarn nf-e2e setup

# Non-interactive with all options specified (ideal for CI with wp-env)
yarn nf-e2e setup --php 8.2 --wp latest --theme twentytwentyfive --frp --non-interactive

# Skip wp-env and use external WordPress (e.g., Lando, Local WP)
yarn nf-e2e setup --skip-wp-env --external-url http://mysite.lndo.site --non-interactive

# External environment with automatic test data installation
yarn nf-e2e setup --skip-wp-env --external-url http://mysite.lndo.site \
  --wp-cli-prefix "lando " --plugins-path /app/wp-content/plugins/ \
  --install-data --non-interactive

# Interactive mode will prompt for external URL and test data installation
yarn nf-e2e setup
# ? Skip wp-env installation? Yes
# ? WordPress site URL: http://localhost:8080
# ? Which local development environment are you using? Lando
# ? Absolute path to wp-content/plugins directory: /app/wp-content/plugins/
# ? Would you like to install the NF E2E Data Generator plugin and generate test data now? Yes
```

### `nf-e2e start`

Start WordPress environment with customized configuration. This command creates/updates `.wp-env.json` and starts wp-env with the specified settings.

**Smart Repository Detection:**
The `start` command automatically detects your repository type and configures plugins accordingly:
- **Ninja Forms Core** (name="ninja-forms"): Installs current codebase as the Ninja Forms plugin
- **Ninja Forms Add-on** (name starts with "ninja-forms-"): Installs latest Ninja Forms core from WordPress.org + current codebase as the add-on
- **Other repositories**: Installs latest Ninja Forms core only (or use `--plugin` to specify a custom plugin)

**🎯 Smart Environment Detection:**
The start command detects if wp-env is already running for your project:
- **Already running + `--no-clean`**: Reuses the existing environment and ports
- **Already running + default**: Stops, cleans, and restarts fresh
- **Multiple projects**: Each project gets unique ports based on directory hash, allowing multiple wp-env instances simultaneously

**🧹 Pristine Environment:**
By default, the start command automatically cleans up existing WordPress installations and caches to ensure a fresh, consistent environment. This eliminates permission issues and ensures reproducible results. Use `--no-clean` to skip cleanup and reuse existing data.

**🔐 Authentication Required:**
Set `GITHUB_TOKEN` environment variable to sync test data from the [nf-e2e-test-data](https://github.com/Saturday-Drive/nf-e2e-test-data) repository. Find the token (`nf-e2e-toolkit-access`) in 1Password.

```bash
yarn nf-e2e start [options]

Options:
  --php <version>     PHP version (e.g., 8.2, 8.1, 8.0, 7.4) (default: 8.2)
  --wp <version>      WordPress version (e.g., latest, 6.4, 6.3) (default: latest)
  --theme <name>      WordPress theme (default: twentytwentyfive)
  --plugin <path>     Path to local plugin to test (for non-NF repositories)
  --no-frp            Skip NF E2E Data Generator plugin installation
  --no-clean          Skip automatic cleanup (keep existing environment)
```

**Examples:**
```bash
# Start with PHP 8.1 and WordPress 6.4 (fresh environment)
yarn nf-e2e start --php 8.1 --wp 6.4

# Start with custom theme and no data generator
yarn nf-e2e start --theme twentytwentythree --no-frp

# Reuse existing environment without cleanup
yarn nf-e2e start --no-clean
```

### `nf-e2e test`

Run E2E tests.

```bash
yarn nf-e2e test [options]

Options:
  -a, --addon <name>     Test a specific addon
  -b, --browser <name>   Browser to use (default: chrome)
  --skip <addons>        Comma-separated list of addons to skip
  --add <addons>         Comma-separated list of addons to test
```

### `nf-e2e init`

Initialize a new test suite for an addon.

```bash
yarn nf-e2e init <addon-name>

# Example
yarn nf-e2e init ninja-forms-stripe
```

### `nf-e2e cleanup`

Clean up test environment, artifacts, and optionally destroy the WordPress environment completely.

```bash
yarn nf-e2e cleanup [options]

Options:
  --repos      Clean up cloned repositories
  --env        Stop WordPress environment
  --destroy    Destroy WordPress environment (removes containers, volumes, and data)
  --artifacts  Remove Cypress artifacts (videos, screenshots)
  --results    Remove test results
  --cache      Remove downloaded plugins cache
  --all        Clean up everything (except destroy - use --destroy explicitly)
```

**Examples:**
```bash
# Interactive mode (prompts for what to clean)
yarn nf-e2e cleanup

# Stop WordPress environment
yarn nf-e2e cleanup --env

# Completely destroy environment (containers, volumes, data)
yarn nf-e2e cleanup --destroy

# Clean everything and destroy environment
yarn nf-e2e cleanup --destroy --all
```

**Difference between `--env` and `--destroy`:**
- `--env`: Stops wp-env containers (keeps volumes/data for next start)
- `--destroy`: **Completely removes** containers, volumes, databases, and cache (requires fresh start)

### `nf-e2e update`

Update nf-e2e-testing-toolkit to the latest version. Automatically detects your package manager (yarn, npm, or pnpm) and installation source (GitHub, npm, or local).

```bash
yarn nf-e2e update

Options:
  -d, --dir <directory>  Target directory (default: current directory)
```

**Features:**
- Automatically detects package manager (yarn, npm, pnpm)
- Detects installation source (GitHub, npm registry, or local path)
- Handles GitHub authentication for private repositories
- Shows real-time output from package manager
- Displays before/after version comparison
- Detects if already at latest version
- Skips local installations with helpful message

**Examples:**
```bash
# Update from GitHub
export GITHUB_TOKEN=your_token_here  # Required for private repos
yarn nf-e2e update

# Update from npm registry
yarn nf-e2e update

# Update in specific directory
yarn nf-e2e update --dir /path/to/project
```

**Note:** If installed from a local path, you'll need to manually pull the latest changes from the repository.

## 🏗️ Project Structure

After running `nf-e2e setup`, your project will have:

```
your-project/
├── .wp-env.json              # WordPress environment config
├── cypress.config.js         # Cypress configuration
├── cypress/
│   ├── e2e/                  # Test files
│   │   └── example.test.js
│   ├── fixtures/             # Test data
│   ├── support/              # Custom commands
│   │   ├── commands.js
│   │   └── e2e.js
│   ├── screenshots/          # Test screenshots (on failure)
│   └── videos/               # Test recordings
├── node_modules/
└── package.json
```

## 📝 Writing Tests

### Basic Test Structure

```javascript
describe('My Addon - Feature Tests', () => {
  beforeEach(() => {
    // Login to WordPress admin
    cy.visit('/wp-admin');
    cy.get('#user_login').type('admin');
    cy.get('#user_pass').type('password');
    cy.get('#wp-submit').click();
  });

  it('should activate the plugin', () => {
    cy.exec(`yarn wp-env run cli wp plugin activate my-addon`, {
      env: process.env,
    }).then((result) => {
      expect(result.code).to.equal(0);
    });
  });

  it('should display settings page', () => {
    cy.visit('/wp-admin/admin.php?page=nf-settings');
    cy.contains('My Addon Settings').should('exist');
  });
});
```

### Using WP-CLI Commands

```javascript
// Execute WP-CLI command
cy.exec('yarn wp-env run cli wp plugin list', {
  env: process.env,
}).then((result) => {
  cy.log(result.stdout);
});

// With NF E2E Data Generator
cy.exec('yarn wp-env run cli wp nf-e2e generate ninja-forms', {
  env: process.env,
});
```

### Custom Cypress Commands

The toolkit includes custom commands for common WordPress tasks:

#### Authentication & Navigation

```javascript
// Login to WordPress admin
cy.login('admin', 'password');

// Activate a plugin
cy.activatePlugin('ninja-forms-stripe');

// Visit plugin admin page
cy.visitPluginPage('ninja-forms');

// Visit post edit page
cy.visitPostEditPage(123);

// Visit submissions page (with optional form ID)
cy.visitSubmissionsPage('1');
cy.visitSubmissionsPageByFormID('1');
cy.visitSubmissionsPageByFormName('Contact Me');
```

#### Form & Data Management

```javascript
// Generate all test data for a collection
cy.generateTestData('post-creation');

// Generate a single test fixture
cy.generateSingleTest('post-creation', '97-post-creation');

// Create form from HTTP fixture (alternative to WP-CLI)
cy.createFormFromFixture('post-creation', 'multiple-csv-headers');

// Create form with specific key (for security tests)
cy.createFormWithKey('Contact Form', 'contact_form_key', [
  { type: 'textbox', label: 'Name', key: 'name' },
  { type: 'email', label: 'Email', key: 'email' }
]);

// Get form ID by test name or key
cy.getFormIdByTestName('97-post-creation').then((formId) => { ... });
cy.getFormIdByKey('contact_form_key').then((formId) => { ... });

// Visit auto-generated test page
cy.visitTestPage('97-post-creation');
```

#### Submissions Table Block (Security Tests)

```javascript
// Create a page with submissions table block
cy.createSubmissionsTablePage('test-submissions', formId, 'Test Page Title');

// Rotate token secret (for token refresh testing)
cy.task('rotateSecret');
```

#### Cleanup Commands

```javascript
// Clean all forms, submissions, and generated pages
cy.cleanupForms();

// Clean only submissions (keep forms)
cy.cleanupSubmissions();
```

#### Utility Commands

```javascript
// Install addon from WordPress.org
cy.installAddon('ninja-forms-conditional-logic');

// Clear modal dialogs
cy.clearModal('.nf-modal');

// Ensure data generator command is available
cy.ensureDataGeneratorCommand().then((cmdPrefix) => {
  // cmdPrefix is 'nf-e2e' or 'nf-data' depending on which plugin is installed
});
```

### Included Cypress Plugins

The toolkit comes pre-configured with powerful Cypress plugins to enhance your testing capabilities:

#### **cypress-axe** - Accessibility Testing
Test your forms and pages for accessibility issues using axe-core:

```javascript
it('should be accessible', () => {
  cy.visit('/my-form-page');
  cy.injectAxe(); // Inject axe-core
  cy.checkA11y(); // Check for accessibility violations
});

// Check specific elements
cy.checkA11y('.nf-form-content');

// Exclude certain elements
cy.checkA11y(null, {
  exclude: ['.third-party-widget']
});
```

#### **cypress-real-events** - Realistic User Interactions
Simulate real browser events (better than cy.click() for complex scenarios):

```javascript
// Real hover (triggers mouseover, mouseenter, etc.)
cy.get('.nf-field').realHover();

// Real click with modifier keys
cy.get('button').realClick({ button: 'right' });

// Real keyboard input
cy.get('input').realType('Hello World');

// Real focus/blur
cy.get('input').realClick().realPress('Tab');
```

#### **cypress-iframe** - Testing iFrames
Easily interact with content inside iframes:

```javascript
// Access iframe content
cy.frameLoaded('#my-iframe');
cy.iframe('#my-iframe').find('.nf-form').should('exist');

// Submit form inside iframe
cy.iframe().find('button[type="submit"]').click();
```

#### **cypress-plugin-tab** - Tab Navigation
Test keyboard navigation with Tab key:

```javascript
// Tab through form fields
cy.get('input[name="name"]').focus().tab();
cy.focused().should('have.attr', 'name', 'email');

// Shift+Tab to go backwards
cy.focused().tab({ shift: true });
```

#### **cypress-fail-fast** - Stop on First Failure
Automatically skip remaining tests after first failure (useful in CI):

```javascript
// Enabled by default when test fails
// Configure in cypress.config.js:
env: {
  FAIL_FAST_STRATEGY: 'run', // Skip remaining tests in current spec
  FAIL_FAST_ENABLED: true,   // Enable fail-fast
  FAIL_FAST_BAIL: 2          // Stop after 2 failures
}
```

#### **Example: Comprehensive Form Test**

```javascript
describe('Accessible Form with Real Interactions', () => {
  it('should be accessible and submit correctly', () => {
    cy.visit('/contact-form');

    // Check accessibility
    cy.injectAxe();
    cy.checkA11y('.nf-form-content');

    // Tab through fields
    cy.get('input[name="name"]').focus();
    cy.focused().realType('John Doe').tab();

    // Verify focus moved to email field
    cy.focused().should('have.attr', 'name', 'email');
    cy.focused().realType('john@example.com').tab();

    // Hover over submit button (tests hover states)
    cy.get('.nf-form-submit').realHover();

    // Real click to submit
    cy.get('.nf-form-submit').realClick();

    // Verify submission
    cy.contains('Thank you').should('be.visible');
  });
});
```

### NF E2E Data Generator Integration

The toolkit includes deep integration with the NF E2E Data Generator plugin for creating test data fixtures. Test data is stored in the [nf-e2e-test-data](https://github.com/Saturday-Drive/nf-e2e-test-data) repository and automatically synced during `nf-e2e start`.

#### What is NF E2E Data Generator?

The NF E2E Data Generator plugin allows you to:
- Store complete form and submission data as JSON fixtures in a central repository
- Generate forms and submissions programmatically for testing
- Create reproducible test scenarios
- Share test cases across team members and repositories
- Automatically sync test data from GitHub

#### Test Data Setup by Environment Type

**wp-env Environment (Default):**
When using the default wp-env environment, test data is automatically handled:

```bash
# 1. Setup creates config files
yarn nf-e2e setup

# 2. Start automatically:
#    - Installs NF E2E Data Generator plugin
#    - Syncs test fixtures from nf-e2e-test-data repository
#    - Generates forms, submissions, and test pages
yarn nf-e2e start

# 3. Run tests - data is already ready
yarn nf-e2e test
```

**External Environment (Lando, DDEV, Local, etc.):**
When using an external WordPress environment, you have two options:

**Option A: Automatic installation during setup (Recommended)**
```bash
# Interactive setup will prompt to install test data
yarn nf-e2e setup
# ? Skip wp-env installation? Yes
# ? Would you like to install the NF E2E Data Generator plugin and generate test data now? Yes

# Or use non-interactive mode with --install-data flag
yarn nf-e2e setup --skip-wp-env --external-url http://mysite.lndo.site \
  --wp-cli-prefix "lando " --plugins-path /app/wp-content/plugins/ \
  --install-data --non-interactive
```

**Option B: Manual installation**
```bash
# 1. Copy the plugin to your plugins directory
cp -r node_modules/@ninja-forms/e2e-testing-toolkit/templates/nf-e2e-data-generator.php \
  /path/to/wp-content/plugins/nf-e2e-data-generator/

# 2. Activate and sync test data
lando wp plugin activate nf-e2e-data-generator
lando wp nf-e2e sync_config --force

# 3. Generate test fixtures
lando wp nf-e2e generate ninja-forms
```

**Available WP-CLI Commands:**
```bash
# Sync test configuration from GitHub
wp nf-e2e sync_config --force

# Generate test data for a collection
wp nf-e2e generate ninja-forms
wp nf-e2e generate stripe
wp nf-e2e generate pdf-submissions

# List available collections
wp nf-e2e list_collections
```

#### Data Generator Commands

**Generate Test Data for a Collection:**
```javascript
// Generate all tests in a collection
cy.generateTestData('post-creation');  // All post-creation tests
cy.generateTestData('stripe');         // All Stripe tests
cy.generateTestData('pdf-submissions'); // All PDF Submissions tests
```

**Generate Single Test Fixture:**
```javascript
// Generate one specific test
cy.generateSingleTest('post-creation', '97-post-creation');
cy.generateSingleTest('pdf-submissions', 'date-in-header');
```

**Alternative: HTTP-based Form Creation:**
```javascript
// Create form via URL (useful in some scenarios)
cy.createFormFromFixture('post-creation', 'multiple-csv-headers');
```

**Visit Auto-Generated Test Page:**
```javascript
// Data generator creates pages with test names as URLs
cy.visitTestPage('97-post-creation');
cy.visitTestPage('metabox-display');
```

**Get Form ID from Test Name:**
```javascript
cy.getFormIdByTestName('97-post-creation').then((formId) => {
  cy.log(`Form ID: ${formId}`);
  cy.visitSubmissionsPage(formId.toString());
});
```

**Cleanup Commands:**
```javascript
// Clean all forms, submissions, and generated pages
cy.cleanupForms();

// Clean only submissions (keep forms)
cy.cleanupSubmissions();
```

#### Data Generator Test Structure

**Basic Test with Data Generator:**
```javascript
describe('Post Creation Feature', () => {
  beforeEach(() => {
    // Clean slate for each test
    cy.cleanupForms();

    // Generate test data
    cy.generateSingleTest('post-creation', '97-post-creation');
  });

  it('should create a post via form submission', () => {
    // Visit the auto-generated test page
    cy.visitTestPage('97-post-creation');

    // Fill out the form
    cy.get('input[name="your_title"]').type('My Test Post');
    cy.get('textarea[name="your_content"]').type('Post content here');

    // Submit
    cy.get('button[type="submit"]').click();

    // Verify success
    cy.contains('Thank you').should('be.visible');
  });
});
```

**Testing with Pre-existing Submissions:**
```javascript
describe('Submission Management', () => {
  before(() => {
    // Generate form with submissions
    cy.generateSingleTest('pdf-submissions', 'populate-merge-tags');
  });

  it('should display submissions in admin', () => {
    cy.login('admin', 'password');

    cy.getFormIdByTestName('populate-merge-tags').then((formId) => {
      cy.visitSubmissionsPage(formId.toString());

      // Verify submissions exist
      cy.get('.submissions-table tbody tr')
        .should('have.length.greaterThan', 0);
    });
  });
});
```

**Multi-Collection Testing:**
```javascript
describe('Multi-Addon Tests', () => {
  before(() => {
    // Generate data for multiple collections
    cy.generateTestData('stripe');
    cy.generateTestData('pdf-submissions');
    cy.generateTestData('post-creation');
  });

  after(() => {
    cy.cleanupForms();
  });

  it('should test Stripe integration', () => {
    cy.visitTestPage('metabox-display');
    // Your Stripe tests here
  });

  it('should test PDF generation', () => {
    cy.visitTestPage('date-in-header');
    // Your PDF tests here
  });
});
```

#### Available Collections

The NF E2E Data Generator includes several pre-configured collections:

| Collection | Description |
|------------|-------------|
| `ninja-forms` | Core Ninja Forms functionality tests |
| `post-creation` | Post Creation add-on tests |
| `pdf-submissions` | PDF Submissions add-on tests |
| `stripe` | Stripe integration tests |
| `paypal-express` | PayPal Express integration tests |
| `uploads` | File uploads functionality tests |
| `civi-crm` | CiviCRM integration tests |

#### Creating Custom Test Fixtures

To create your own test fixtures, add them to the [nf-e2e-test-data](https://github.com/Saturday-Drive/nf-e2e-test-data) repository:

```
nf-e2e-test-data/
└── your-collection/
    ├── your-collection-collection.json  # Collection metadata
    ├── forms/
    │   └── your-test.json               # Form configuration (NFF export)
    ├── submissions/
    │   └── your-test.json               # Submission data (optional)
    ├── uploads/
    │   └── your-test.json               # File uploads (optional)
    └── medias/
        └── image.png                    # Media files (optional)
```

**Collection JSON Structure:**
```json
{
  "id": "your-collection",
  "label": "Your Collection",
  "tests": {
    "test-identifier": {
      "id": "your-test",
      "label": "Test Description",
      "description": "Detailed description",
      "form-import-filename": "your-test",
      "submissions-import-filename": "your-test"
    }
  }
}
```

#### Test Data Best Practices

1. **Clean State**: Always use `cy.cleanupForms()` in `beforeEach` for isolated tests
2. **Single Responsibility**: Each test fixture should test one specific scenario
3. **Descriptive Names**: Use clear, descriptive names for test files (e.g., `97-categories-with-commas`)
4. **Central Repository**: Add fixtures to [nf-e2e-test-data](https://github.com/Saturday-Drive/nf-e2e-test-data) for sharing across all projects
5. **Documentation**: Document complex fixtures with comments in the JSON files

#### Example: Complete Test Suite

See [templates/e2e-data-generator-example.test.js](templates/e2e-data-generator-example.test.js) for a comprehensive example demonstrating all data generator features.

```javascript
// Quick example showing common patterns
describe('E2E Data Generator Complete Example', () => {
  beforeEach(() => {
    cy.cleanupForms();
  });

  it('should handle complete user journey', () => {
    // 1. Generate test data
    cy.generateSingleTest('post-creation', '97-post-creation');

    // 2. Visit test page
    cy.visitTestPage('97-post-creation');

    // 3. Fill and submit form
    cy.get('input[name="your_title"]').type('Test Post');
    cy.get('button[type="submit"]').click();

    // 4. Verify result
    cy.contains('Thank you').should('be.visible');

    // 5. Verify WordPress side effect
    cy.login('admin', 'password');
    cy.visit('/wp-admin/edit.php');
    cy.contains('Test Post').should('exist');
  });
});
```

## ⚙️ Configuration

### Cypress Configuration

The default `cypress.config.js` includes:

- Base URL: `http://localhost:8888`
- Timeouts optimized for WordPress
- Video recording on failure
- Screenshot on failure
- Retry logic (2 retries in CI)
- Custom task for running shell commands

### WP-env Configuration

The default `.wp-env.json` includes:

- Latest WordPress core
- Latest Ninja Forms plugin
- PHP 8.2
- Development port: 8888
- Tests port: 8889
- Debug settings enabled

### Customization

You can override any configuration after setup:

```javascript
// cypress.config.js
module.exports = {
  ...require('@ninja-forms/e2e-testing-toolkit').getCypressConfig(),
  // Your custom overrides
  video: true,
  viewportWidth: 1280,
};
```

## 🔧 Advanced Usage

### Running Tests in GitHub Actions

All `nf-e2e` commands support CLI parameters and automatically detect CI environments, making them perfect for GitHub Actions with matrix strategy.

**Quick Example:**

```yaml
name: E2E Tests

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest

    strategy:
      matrix:
        php: ['8.1', '8.2', '8.3']
        wp: ['6.4', 'latest']

    env:
      GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}

    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '18'
          cache: 'yarn'

      - name: Install dependencies
        run: yarn install --frozen-lockfile

      - name: Setup E2E testing
        run: yarn nf-e2e setup --php ${{ matrix.php }} --wp ${{ matrix.wp }} --theme twentytwentyfour --frp --non-interactive

      - name: Start WordPress environment
        run: yarn nf-e2e start

      - name: Run E2E tests
        run: yarn nf-e2e test --browser chrome

      - name: Upload artifacts
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: cypress-artifacts-php${{ matrix.php }}-wp${{ matrix.wp }}
          path: |
            cypress/videos
            cypress/screenshots

      - name: Cleanup
        if: always()
        run: yarn nf-e2e cleanup --all
```

**📚 For complete GitHub Actions integration documentation including:**
- Matrix strategy examples for core and add-on repositories
- Multiple workflow templates (quick tests, full regression, scheduled runs)
- Best practices and troubleshooting
- Performance optimization tips

**See: [GitHub Actions Integration Guide](.claude/GITHUB_ACTIONS_INTEGRATION.md)**

### Using with Multiple Add-ons

```bash
# Test specific addons
yarn nf-e2e test --add "ninja-forms-stripe,ninja-forms-paypal"

# Skip certain addons
yarn nf-e2e test --skip "ninja-forms-legacy,ninja-forms-deprecated"
```

### Programmatic Usage

```javascript
const { setupProject, getCypressConfig } = require('@ninja-forms/e2e-testing-toolkit');

// Setup a project programmatically
await setupProject('/path/to/project');

// Get configuration
const config = getCypressConfig();
```

## 🐛 Troubleshooting

### WordPress Environment Not Starting

```bash
# Check Docker is running
docker ps

# Restart wp-env
yarn wp-env stop
yarn wp-env start

# View logs
yarn wp-env logs
```

### Tests Failing with Timeout

Increase timeouts in `cypress.config.js`:

```javascript
module.exports = {
  defaultCommandTimeout: 15000,
  pageLoadTimeout: 90000,
  requestTimeout: 15000,
};
```

### Plugin Not Activating

Ensure the plugin is installed in wp-env:

```bash
yarn wp-env run cli wp plugin list
```

Add to `.wp-env.json` if missing:

```json
{
  "plugins": [
    "https://downloads.wordpress.org/plugin/ninja-forms.latest.zip",
    "./path-to-your-plugin"
  ]
}
```

## 🔍 Troubleshooting

### Common Issues

**WordPress environment won't start:**
```bash
# Clear Docker cache
yarn wp-env clean all
docker system prune -a --volumes

# Restart environment
yarn nf-e2e start
```

**Authentication errors with GitHub:**
```bash
# Ensure GITHUB_TOKEN is set
export GITHUB_TOKEN=your_token_here

# Verify it's set
echo $GITHUB_TOKEN
```

**Update command says success but nothing changed:**
- Check the before/after version output
- Verify package.json shows the updated version
- Try running with `--verbose` flag (coming soon)

**Tests fail to connect to WordPress:**
```bash
# Verify WordPress is running
curl http://localhost:8888

# Check wp-env logs
yarn wp-env logs
```

For more detailed troubleshooting, see [Troubleshooting Guide](.claude/TROUBLESHOOTING.md).

## 🌐 External Resources

- [Cypress Documentation](https://docs.cypress.io/)
- [WP-env Documentation](https://developer.wordpress.org/block-editor/reference-guides/packages/packages-env/)
- [Ninja Forms Documentation](https://ninjaforms.com/docs/)

## 🤝 Contributing

Contributions are welcome! See our [Contributing Guide](docs/CONTRIBUTING.md) for details.

Quick overview:
1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests if applicable
5. Submit a pull request

## 📄 License

GPL-2.0-or-later - see [LICENSE](LICENSE) file for details.

## 🔗 Links

- [GitHub Repository](https://github.com/Saturday-Drive/nf-e2e-testing-toolkit)
- [Ninja Forms](https://ninjaforms.com/)
- [Saturday Drive](https://github.com/Saturday-Drive)

## 💡 Support

For issues, questions, or contributions:

- [Open an issue](https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/issues)
- Contact: support@ninjaforms.com

---

Made with ❤️ by [Saturday Drive](https://github.com/Saturday-Drive)
