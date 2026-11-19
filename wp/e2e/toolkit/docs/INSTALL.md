# Installation Guide

## Prerequisites

- Node.js >= 18.0.0
- npm >= 9.0.0 (or yarn)
- Docker (for wp-env)
- Git

## Installation Methods

### Method 1: Install from GitHub (Recommended)

This method allows you to install directly from the GitHub repository.

#### Using npm

```bash
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit
```

#### Using yarn

```bash
yarn add -D github:Saturday-Drive/nf-e2e-testing-toolkit
```

#### From a specific branch

```bash
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit#develop
```

#### From a specific tag/release

```bash
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit#v1.0.0
```

### Method 2: Install from Local Directory

If you're developing or testing locally:

```bash
# Using npm
npm install --save-dev /path/to/nf-e2e-testing-toolkit

# Using yarn
yarn add -D /path/to/nf-e2e-testing-toolkit
```

### Method 3: Install as Link (Development)

For active development:

```bash
# In the toolkit directory
cd /path/to/nf-e2e-testing-toolkit
npm link        # or: yarn link

# In your project directory
cd /path/to/your-project
npm link @ninja-forms/e2e-testing-toolkit
# or
yarn link @ninja-forms/e2e-testing-toolkit
```

## Post-Installation

After installation, you'll see helpful output with quick start commands:

```
✅ Ninja Forms E2E Testing Toolkit installed successfully!

Quick Start:

  1. Set up your project:
     $ nf-e2e-setup

  2. Run tests:
     $ nf-e2e-test

  3. Clean up:
     $ nf-e2e-cleanup
```

## Verify Installation

Check that the CLI is available:

```bash
yarn nf-e2e --version
# or
yarn nf-e2e --version
```

You should see the version number (e.g., `1.0.0`).

## Using in package.json

Add convenient scripts to your `package.json`:

```json
{
  "scripts": {
    "e2e:setup": "nf-e2e-setup",
    "e2e:start": "nf-e2e-start",
    "e2e:test": "nf-e2e-test",
    "e2e:test:addon": "nf-e2e-test --addon",
    "e2e:cleanup": "nf-e2e-cleanup",
    "e2e:init": "nf-e2e init"
  }
}
```

Then run with:

```bash
npm run e2e:setup    # or: yarn e2e:setup
npm run e2e:test     # or: yarn e2e:test
```

## GitHub Repository Setup

### Add to package.json

In your project's `package.json`:

```json
{
  "devDependencies": {
    "@ninja-forms/e2e-testing-toolkit": "github:Saturday-Drive/nf-e2e-testing-toolkit#v1.0.0"
  }
}
```

### Private Repository Access

If the toolkit repository is private, you'll need authentication. Choose the method that best fits your workflow:

#### Option 1: Using Personal Access Token (PAT) - Recommended for CI/CD

**Step 1: Create a GitHub Personal Access Token**

1. Go to GitHub Settings → Developer settings → Personal access tokens → Tokens (classic)
2. Click "Generate new token (classic)"
3. Give it a name (e.g., "nf-e2e-toolkit-access")
4. Select scopes:
   - `repo` (full control of private repositories)
5. Click "Generate token"
6. **Copy the token immediately** (you won't see it again!)

**Step 2: Set the token in your environment**

```bash
# On macOS/Linux (add to ~/.bashrc or ~/.zshrc for persistence)
export GITHUB_TOKEN=ghp_your_personal_access_token_here

# On Windows (PowerShell)
$env:GITHUB_TOKEN="ghp_your_personal_access_token_here"

# On Windows (CMD)
set GITHUB_TOKEN=ghp_your_personal_access_token_here
```

**Step 3: Install using HTTPS with token**

```bash
# Using npm
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit

# Using yarn
yarn add -D github:Saturday-Drive/nf-e2e-testing-toolkit
```

**In package.json:**
```json
{
  "devDependencies": {
    "@ninja-forms/e2e-testing-toolkit": "github:Saturday-Drive/nf-e2e-testing-toolkit#v1.0.0"
  }
}
```

Then run `npm install` or `yarn install` with the `GITHUB_TOKEN` environment variable set.

#### Option 2: Using SSH Keys - Recommended for Local Development

**Step 1: Ensure SSH key is added to GitHub**

```bash
# Check if you have an SSH key
ls -la ~/.ssh

# If not, generate one
ssh-keygen -t ed25519 -C "your_email@example.com"

# Add SSH key to ssh-agent
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/id_ed25519

# Copy public key to clipboard (macOS)
pbcopy < ~/.ssh/id_ed25519.pub

# Or display it to copy manually
cat ~/.ssh/id_ed25519.pub
```

Add the public key to GitHub: Settings → SSH and GPG keys → New SSH key

**Step 2: Install using SSH format**

```bash
# Direct installation (npm)
npm install --save-dev git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git#v1.0.0

# Direct installation (yarn)
yarn add -D git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git#v1.0.0
```

**In package.json:**
```json
{
  "devDependencies": {
    "@ninja-forms/e2e-testing-toolkit": "git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git#v1.0.0"
  }
}
```

Then run `npm install` or `yarn install`.

#### Option 3: Using .npmrc File

Create a `.npmrc` file in your project root (for project-specific config) or in your home directory (for global config):

```bash
# Create .npmrc in project root
touch .npmrc
```

Add the following content:
```
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

**Important:** Add `.npmrc` to `.gitignore` if it contains your token directly:
```bash
echo ".npmrc" >> .gitignore
```

#### Option 4: Using Git Credentials

Configure Git to use credentials helper:

```bash
# Store credentials in cache (temporary)
git config --global credential.helper cache

# Store credentials permanently (use with caution)
git config --global credential.helper store
```

Then when you run `npm install` or `yarn install`, Git will prompt for credentials once and cache them.

#### Which Method Should You Use?

| Method | Best For | Pros | Cons |
|--------|----------|------|------|
| **PAT (Option 1)** | CI/CD, GitHub Actions | Easy to rotate, works everywhere | Needs environment variable |
| **SSH (Option 2)** | Local development | Most secure, no tokens to manage | Requires SSH setup |
| **.npmrc (Option 3)** | Team projects | Centralized config | Risk of committing tokens |
| **Git Credentials (Option 4)** | Quick setup | Simple | Less secure |

**Recommendation:**
- **Local Development:** Use SSH keys (Option 2)
- **CI/CD Pipelines:** Use PAT with GitHub Secrets (Option 1)
- **Team Projects:** Use PAT with .npmrc and environment variables (Option 3)

## GitHub Actions Setup

When using this toolkit in GitHub Actions, you need to provide authentication for private repository access.

### Basic Setup (Using Built-in GITHUB_TOKEN)

The `GITHUB_TOKEN` secret is automatically available in GitHub Actions:

```yaml
name: E2E Tests

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '18'

      - name: Install dependencies
        run: npm ci
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}

      - name: Start WordPress environment
        run: yarn nf-e2e-start

      - name: Run E2E tests
        run: yarn nf-e2e-test
```

### Using Personal Access Token (PAT)

For better control or cross-repository access, use a custom PAT:

**Step 1: Create a PAT and add to GitHub Secrets**

1. Create a PAT with `repo` scope (see Option 1 above)
2. Go to your repository → Settings → Secrets and variables → Actions
3. Click "New repository secret"
4. Name: `GH_PAT` (or any name you prefer)
5. Value: Your personal access token
6. Click "Add secret"

**Step 2: Use in workflow**

```yaml
name: E2E Tests

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '18'

      - name: Install dependencies
        run: npm ci
        env:
          GITHUB_TOKEN: ${{ secrets.GH_PAT }}

      - name: Start WordPress environment
        run: yarn nf-e2e-start --php 8.2 --wp latest

      - name: Run E2E tests
        run: yarn nf-e2e-test --browser chrome

      - name: Upload test artifacts on failure
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: cypress-artifacts
          path: |
            cypress/videos
            cypress/screenshots
```

### Advanced: Matrix Testing

Test across multiple PHP and WordPress versions:

```yaml
name: E2E Tests Matrix

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        php: ['8.2', '8.1', '8.0']
        wp: ['latest', '6.4', '6.3']

    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: '18'

      - name: Install dependencies
        run: npm ci
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}

      - name: Start WordPress (PHP ${{ matrix.php }}, WP ${{ matrix.wp }})
        run: yarn nf-e2e-start --php ${{ matrix.php }} --wp ${{ matrix.wp }}

      - name: Run E2E tests
        run: yarn nf-e2e-test

      - name: Upload artifacts
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: test-results-php${{ matrix.php }}-wp${{ matrix.wp }}
          path: |
            cypress/videos
            cypress/screenshots
```

### Troubleshooting GitHub Actions

**Problem: "Authentication failed" or "Repository not found"**

Solution:
1. Verify `GITHUB_TOKEN` has correct permissions
2. For private repos, ensure the token has `repo` scope
3. Check if the repository URL in `package.json` is correct

**Problem: "Rate limit exceeded"**

Solution: Use a Personal Access Token instead of the built-in `GITHUB_TOKEN`

## Troubleshooting

### Error: "Cannot find module '@ninja-forms/e2e-testing-toolkit'"

**Solution**: The package may not be installed correctly. Try:

```bash
# Remove and reinstall
rm -rf node_modules package-lock.json
npm install
```

### Error: "Repository not found" or "Authentication required"

**Solution**: This occurs when trying to install from a private GitHub repository without proper authentication.

**For Local Development:**

```bash
# Option 1: Set GITHUB_TOKEN environment variable
export GITHUB_TOKEN=your_personal_access_token
npm install

# Option 2: Use SSH instead
# Update package.json to use git+ssh:// format
npm install --save-dev git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git

# Option 3: Configure Git credentials
git config --global credential.helper cache
npm install
# Enter credentials when prompted
```

**For CI/CD:**

```yaml
# Ensure GITHUB_TOKEN is set in your workflow
- name: Install dependencies
  run: npm ci
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

### Error: "fatal: could not read Username/Password"

**Solution**: Git needs authentication credentials.

```bash
# Use SSH authentication instead of HTTPS
npm install --save-dev git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git

# Or set up Git credential manager
git config --global credential.helper store
```

### Error: "The requested URL returned error: 403"

**Solution**: Your Personal Access Token may be expired or lack proper permissions.

1. Check token expiration in GitHub Settings
2. Ensure token has `repo` scope for private repositories
3. Generate a new token if necessary
4. Update your environment variable:

```bash
export GITHUB_TOKEN=new_token_here
npm install
```

### Error: "permission denied" when running CLI commands

**Solution**: Ensure scripts are executable:

```bash
# In the toolkit directory
chmod +x bin/*.js
chmod +x scripts/*.sh
```

### Error: "GitHub rate limit exceeded"

**Solution**: Authenticate with GitHub:

```bash
# Set your PAT
export GITHUB_TOKEN=your_token_here

# Or use SSH instead of HTTPS
git config --global url."git@github.com:".insteadOf "https://github.com/"
```

### Docker not running

**Solution**: wp-env requires Docker. Start Docker Desktop or Docker daemon:

```bash
# On macOS/Windows
# Start Docker Desktop

# On Linux
sudo systemctl start docker
```

## Updating

### Update to latest version

```bash
npm update @ninja-forms/e2e-testing-toolkit
# or
yarn upgrade @ninja-forms/e2e-testing-toolkit
```

### Update to specific version

```bash
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit#v1.1.0
# or
yarn add -D github:Saturday-Drive/nf-e2e-testing-toolkit#v1.1.0
```

## Uninstalling

```bash
npm uninstall @ninja-forms/e2e-testing-toolkit
# or
yarn remove @ninja-forms/e2e-testing-toolkit
```

## Next Steps

After installation, proceed to the [Quick Start](README.md#quick-start) guide in the README.

## Support

For installation issues:

1. Check the [Troubleshooting](#troubleshooting) section above
2. Review the [README](README.md)
3. [Open an issue](https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/issues)
