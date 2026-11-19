# 🚀 Quick Installation Guide - Private Repository

## Repository Status

The `nf-e2e-testing-toolkit` repository is **private** and accessible only to the **Saturday-Drive organization**.

---

## Prerequisites

You need to authenticate with GitHub before installing. Choose one option:

### Option 1: SSH Keys (Recommended - 5 minutes setup)

```bash
# 1. Generate SSH key (if you don't have one)
ssh-keygen -t ed25519 -C "your-email@example.com"

# 2. Add to SSH agent
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/id_ed25519

# 3. Copy your public key
cat ~/.ssh/id_ed25519.pub

# 4. Add to GitHub
# Go to: https://github.com/settings/keys
# Click "New SSH key", paste the key, and save

# 5. Test connection
ssh -T git@github.com
```

### Option 2: Personal Access Token (Alternative)

```bash
# 1. Create token
# Go to: https://github.com/settings/tokens
# Generate new token with "repo" scope
# Copy the token

# 2. Configure Git
git config --global url."https://YOUR_TOKEN@github.com/".insteadOf "https://github.com/"
```

📖 **Full authentication guide**: [GITHUB_AUTH_GUIDE.md](GITHUB_AUTH_GUIDE.md)

---

## Installation Commands

Once authenticated, choose the method that matches your authentication:

### With SSH Authentication (Recommended)

```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git
```

Or with npm:
```bash
npm install --save-dev git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git
```

### With HTTPS Authentication (Token or .netrc configured)

```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

Or with npm:
```bash
npm install --save-dev github:Saturday-Drive/nf-e2e-testing-toolkit
```

---

## After Installation

The postinstall script will automatically:
- ✅ Copy `cypress.config.js` to your project
- ✅ Copy `.wp-env.json` to your project
- ✅ Copy `cypress/` support files
- ✅ Display success message

---

## Usage

### Start WordPress Environment
```bash
yarn nf-e2e start --php 8.2 --wp latest --theme twentytwentyfour
```

### Access WordPress
- **URL**: http://localhost:8888
- **Admin**: http://localhost:8888/wp-admin
- **Username**: `admin`
- **Password**: `password`

### Run Tests
```bash
yarn nf-e2e test
```

### Cleanup
```bash
yarn nf-e2e cleanup --all
```

---

## Troubleshooting

### Error: "Failed listing refs" or "403 Forbidden"

**Cause**: Not authenticated with GitHub

**Solution**:
1. Follow the authentication steps above
2. See [GITHUB_AUTH_GUIDE.md](GITHUB_AUTH_GUIDE.md) for detailed instructions

### Error: "Repository not found"

**Cause**: Not added to Saturday-Drive organization

**Solution**: Contact organization admin to add you to the organization

### Error: "Permission denied (publickey)"

**Cause**: SSH key not configured

**Solution**:
```bash
ssh-keygen -t ed25519 -C "your-email@example.com"
ssh-add ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub
# Add to: https://github.com/settings/keys
```

---

## For Team Members

If you're part of the Saturday-Drive organization:

1. ✅ **Verify organization membership**: https://github.com/orgs/Saturday-Drive/people
2. ✅ **Verify repository access**: https://github.com/Saturday-Drive/nf-e2e-testing-toolkit
3. ✅ **Setup authentication** (SSH or token)
4. ✅ **Install package** using commands above

---

## Complete Documentation

- **[GITHUB_AUTH_GUIDE.md](GITHUB_AUTH_GUIDE.md)** - Complete authentication guide
- **[QUICK_START.md](QUICK_START.md)** - Usage guide
- **[INSTALLATION_REPORT.md](INSTALLATION_REPORT.md)** - Technical details
- **[FINAL_REPORT.md](FINAL_REPORT.md)** - Complete summary

---

## Need Help?

1. Check [GITHUB_AUTH_GUIDE.md](GITHUB_AUTH_GUIDE.md) for authentication issues
2. Check [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md) for deployment status
3. Open issue on GitHub repository
4. Contact Saturday-Drive organization admin

---

**Quick Setup (SSH - Recommended)**

```bash
# One-time setup
ssh-keygen -t ed25519 -C "your-email@example.com"
ssh-add ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub  # Add to https://github.com/settings/keys

# Install
yarn add -D @ninja-forms/e2e-testing-toolkit@git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git

# Use
yarn nf-e2e start
```

**Status**: ✅ Ready (requires authentication)
