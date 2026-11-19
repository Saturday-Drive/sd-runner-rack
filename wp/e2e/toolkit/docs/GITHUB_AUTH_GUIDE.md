# 🔐 GitHub Authentication Guide for Private Repository

## Issue

The `nf-e2e-testing-toolkit` repository is **private** and accessible only to the Saturday-Drive organization. To install it locally, you need to authenticate Git with GitHub.

---

## Solution Options

### Option 1: SSH Keys (Recommended)

#### 1.1 Check if you have SSH keys
```bash
ls -la ~/.ssh
# Look for id_rsa.pub, id_ed25519.pub, or similar
```

#### 1.2 If no SSH key exists, create one
```bash
ssh-keygen -t ed25519 -C "your-email@example.com"
# Press Enter to accept default location
# Optionally set a passphrase
```

#### 1.3 Add SSH key to SSH agent
```bash
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/id_ed25519
```

#### 1.4 Copy your public key
```bash
cat ~/.ssh/id_ed25519.pub
# Copy the entire output
```

#### 1.5 Add to GitHub
1. Go to https://github.com/settings/keys
2. Click "New SSH key"
3. Paste your public key
4. Give it a title (e.g., "Work Laptop")
5. Click "Add SSH key"

#### 1.6 Test SSH connection
```bash
ssh -T git@github.com
# Should say: "Hi username! You've successfully authenticated"
```

#### 1.7 Update repository remote (if needed)
```bash
cd /home/apps/vslan/nf-e2e-testing-toolkit
git remote -v
# If using HTTPS, change to SSH:
git remote set-url origin git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git
```

#### 1.8 Install using SSH URL
```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git
```

---

### Option 2: Personal Access Token (PAT)

#### 2.1 Create Personal Access Token
1. Go to https://github.com/settings/tokens
2. Click "Generate new token" → "Generate new token (classic)"
3. Give it a name: "nf-e2e-toolkit-access"
4. Set expiration (recommend 90 days or No expiration for CI/CD)
5. Select scopes:
   - ✅ `repo` (Full control of private repositories)
   - ✅ `read:org` (Read org and team membership)
6. Click "Generate token"
7. **COPY THE TOKEN** - you won't see it again!

#### 2.2 Configure Git to use token

**Option A: Store in Git credential helper (Recommended)**
```bash
# Configure credential helper
git config --global credential.helper store

# Install using HTTPS with token embedded
yarn add -D @ninja-forms/e2e-testing-toolkit@https://YOUR_TOKEN@github.com/Saturday-Drive/nf-e2e-testing-toolkit.git
```

**Option B: Use .netrc file**
```bash
# Create or edit ~/.netrc
nano ~/.netrc

# Add these lines:
machine github.com
login YOUR_GITHUB_USERNAME
password YOUR_PERSONAL_ACCESS_TOKEN

# Save and protect the file
chmod 600 ~/.netrc
```

Then install normally:
```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

**Option C: Environment variable (for CI/CD)**
```bash
# Set environment variable
export GITHUB_TOKEN=your_token_here

# Or in your shell profile (~/.bashrc or ~/.zshrc)
echo 'export GITHUB_TOKEN=your_token_here' >> ~/.bashrc
source ~/.bashrc
```

#### 2.3 Configure Git to use token for all GitHub operations
```bash
git config --global url."https://YOUR_TOKEN@github.com/".insteadOf "https://github.com/"
```

---

### Option 3: GitHub CLI (gh)

#### 3.1 Install GitHub CLI
```bash
# On Ubuntu/Debian
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null
sudo apt update
sudo apt install gh

# On macOS
brew install gh
```

#### 3.2 Authenticate
```bash
gh auth login
# Follow the prompts:
# - GitHub.com
# - HTTPS
# - Authenticate with web browser or token
```

#### 3.3 Install package
```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

---

## Recommended: SSH Keys for Local Development

For local development, **SSH keys are the most secure and convenient option**:

```bash
# Quick setup
ssh-keygen -t ed25519 -C "your-email@example.com"
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub
# Copy output and add to https://github.com/settings/keys

# Test
ssh -T git@github.com

# Install
yarn add -D @ninja-forms/e2e-testing-toolkit@git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git
```

---

## Updated Installation Commands

Once authenticated, use one of these commands:

### With SSH (Recommended for local dev)
```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git
```

### With HTTPS + Token
```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@https://YOUR_TOKEN@github.com/Saturday-Drive/nf-e2e-testing-toolkit.git
```

### With HTTPS (after configuring .netrc or credential helper)
```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

---

## For Team Members

### Quick Setup for Team

**1. Organization Members:**
Ensure you're added to the Saturday-Drive organization on GitHub:
- https://github.com/orgs/Saturday-Drive/people

**2. Repository Access:**
Ensure you have at least "Read" access to the repository:
- https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/settings/access

**3. Choose Authentication Method:**
- **Local Development**: SSH keys (one-time setup)
- **CI/CD**: Personal Access Token or Deploy Keys

---

## Testing Your Authentication

### Test SSH:
```bash
ssh -T git@github.com
# Expected: "Hi username! You've successfully authenticated"
```

### Test HTTPS with token:
```bash
git ls-remote https://github.com/Saturday-Drive/nf-e2e-testing-toolkit.git
# Should list refs without error
```

### Test installation:
```bash
# Create test directory
mkdir -p /tmp/test-install
cd /tmp/test-install
yarn init -y

# Try installation (using your chosen method)
yarn add -D @ninja-forms/e2e-testing-toolkit@git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git
```

---

## Troubleshooting

### Error: Permission denied (publickey)
**Solution**: SSH key not configured or not added to GitHub
```bash
# Generate new key
ssh-keygen -t ed25519 -C "your-email@example.com"
# Add to GitHub: https://github.com/settings/keys
```

### Error: Authentication failed
**Solution**: Token expired or incorrect
```bash
# Create new token: https://github.com/settings/tokens
# Update .netrc or credential helper
```

### Error: Repository not found
**Solution**: Not added to organization or repository
- Check: https://github.com/Saturday-Drive/nf-e2e-testing-toolkit
- Contact organization admin to add you

---

## CI/CD Configuration

### GitHub Actions
```yaml
- name: Install dependencies
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  run: |
    yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

### GitLab CI
```yaml
before_script:
  - git config --global url."https://${GITHUB_TOKEN}@github.com/".insteadOf "https://github.com/"
  - yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

---

## Security Best Practices

1. ✅ Use SSH keys for local development
2. ✅ Use Deploy Keys for production servers
3. ✅ Use Personal Access Tokens with minimal scopes
4. ✅ Set token expiration dates
5. ✅ Never commit tokens to repositories
6. ✅ Use environment variables for tokens in CI/CD
7. ✅ Rotate tokens regularly
8. ✅ Revoke unused tokens

---

## Quick Reference

| Method | Local Dev | CI/CD | Security | Ease |
|--------|-----------|-------|----------|------|
| SSH Keys | ✅ Best | ❌ No | ⭐⭐⭐⭐⭐ | ⭐⭐⭐⭐ |
| PAT + .netrc | ✅ Good | ✅ Good | ⭐⭐⭐⭐ | ⭐⭐⭐⭐⭐ |
| PAT in URL | ❌ No | ✅ Best | ⭐⭐⭐ | ⭐⭐⭐⭐ |
| GitHub CLI | ✅ Good | ❌ No | ⭐⭐⭐⭐ | ⭐⭐⭐⭐⭐ |

---

**Recommendation for Your Case:**

Since you're in the Saturday-Drive organization:

1. **Setup SSH keys** (one-time, 5 minutes)
2. **Install using SSH URL**:
   ```bash
   yarn add -D @ninja-forms/e2e-testing-toolkit@git+ssh://git@github.com:Saturday-Drive/nf-e2e-testing-toolkit.git
   ```

This is the most secure and convenient option for local development.
