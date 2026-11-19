# 🚀 Deployment Guide - nf-e2e-testing-toolkit

## Current Status

The package has been fully configured but needs to be pushed to GitHub before it can be installed.

---

## Prerequisites

Before deployment, ensure you have:

1. ✅ GitHub repository created at `https://github.com/Saturday-Drive/nf-e2e-testing-toolkit`
2. ✅ Write access to the repository
3. ✅ Git configured locally

---

## Step 1: Commit Changes

The following changes need to be committed to the nf-e2e-testing-toolkit repository:

### New Files Created:
- ✅ `bin/start.js` - Environment starter command
- ✅ Updated `lib/postinstall.js` - Enhanced postinstall script
- ✅ Updated `package.json` - Added nf-e2e-start bin entry
- ✅ Updated `README.md` - Corrected installation commands

### Modified Files (if any):
```bash
cd /home/apps/vslan/nf-e2e-testing-toolkit
git status
```

### Commit Commands:
```bash
cd /home/apps/vslan/nf-e2e-testing-toolkit

# Stage all changes
git add .

# Commit with descriptive message
git commit -m "Add environment start command with FRP integration

- Add bin/start.js for starting WordPress environment
- Support precise PHP/WP/Theme version control via CLI flags
- Automatically download and install Failure Reproduction Plugin latest release
- Filter FRP releases to exclude documentation ZIP files
- Activate plugins and generate test data automatically
- Update postinstall.js to auto-copy config files
- Update package.json with nf-e2e-start bin entry
- Correct installation commands in README.md"
```

---

## Step 2: Push to GitHub

```bash
cd /home/apps/vslan/nf-e2e-testing-toolkit

# Push to main branch
git push origin main

# Or if pushing for the first time
git push -u origin main
```

---

## Step 3: Verify Repository is Public

Ensure the repository at `https://github.com/Saturday-Drive/nf-e2e-testing-toolkit` is:

1. **Public** (or accessible to your team)
2. **Contains all files** including:
   - bin/start.js
   - lib/postinstall.js (updated)
   - package.json (updated)
   - README.md (updated)

You can verify by visiting:
```
https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/blob/main/bin/start.js
```

---

## Step 4: Test Installation

Once pushed, test the installation in a test project:

```bash
# Create test directory
mkdir test-nf-e2e
cd test-nf-e2e

# Initialize package.json
yarn init -y

# Install the toolkit
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

**Expected output:**
- Package downloads successfully
- Postinstall script runs
- Config files copied to project root
- Success message displayed

---

## Step 5: Verify Installation

After successful installation, verify:

```bash
# Check config files were created
ls -la cypress.config.js .wp-env.json
ls -la cypress/

# Check CLI commands are available
yarn nf-e2e --version
yarn nf-e2e --help
```

---

## Step 6: Test Environment Start

Test the new start command:

```bash
# Start with defaults
yarn nf-e2e start

# Should output:
# ✅ Configuration file updated
# ✅ WordPress environment started
# ✅ Plugins activated
# ✅ FRP test data generated
# ✅ WordPress environment is ready!
```

Access WordPress at http://localhost:8888 to verify everything works.

---

## Alternative: Local Development Installation

While testing before pushing to GitHub, you can install from the local path:

```bash
# In your test project
yarn add -D file:/home/apps/vslan/nf-e2e-testing-toolkit

# Or create a symlink
yarn link /home/apps/vslan/nf-e2e-testing-toolkit
```

This allows you to test changes without pushing to GitHub first.

---

## Troubleshooting

### Error: Failed listing refs / 403

**Cause**: Repository doesn't exist or isn't accessible

**Solutions**:
1. Verify repository exists at https://github.com/Saturday-Drive/nf-e2e-testing-toolkit
2. Ensure repository is public or you have access
3. Check you've pushed the latest changes: `git push origin main`

### Error: Package not found

**Cause**: Changes not yet pushed to GitHub

**Solution**: Complete Steps 1-2 above to commit and push changes

### Postinstall doesn't run

**Cause**: Package installed but postinstall script failed

**Solution**: Run manually:
```bash
yarn nf-e2e setup
```

---

## Complete Deployment Checklist

Before announcing the package is ready:

- [ ] All changes committed to nf-e2e-testing-toolkit
- [ ] Changes pushed to GitHub main branch
- [ ] Repository is public/accessible
- [ ] Tested installation from GitHub in clean project
- [ ] Verified postinstall copies config files
- [ ] Tested `yarn nf-e2e start` command
- [ ] Verified FRP downloads and activates correctly
- [ ] Tested `yarn nf-e2e test` command
- [ ] Documentation is accurate and up-to-date
- [ ] CHANGELOG.md is updated with changes

---

## Final Installation Command

Once deployed, users install with:

```bash
yarn add -D @ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit
```

---

## Next Steps After Deployment

1. **Update CHANGELOG.md** with version 1.0.0 changes
2. **Tag release** on GitHub:
   ```bash
   git tag -a v1.0.0 -m "Release v1.0.0 - Full E2E testing toolkit"
   git push origin v1.0.0
   ```

3. **Create GitHub Release** with:
   - Release notes
   - Installation instructions
   - Usage examples

4. **Update consuming projects**:
   - Ninja Forms core
   - All add-on repositories
   - Documentation repositories

---

## Support

After deployment, if users encounter issues:

1. Check [CORRECTED_INSTALL.md](../CORRECTED_INSTALL.md) for installation troubleshooting
2. Check [INSTALLATION_REPORT.md](../INSTALLATION_REPORT.md) for complete technical details
3. Check [QUICK_START.md](../QUICK_START.md) for usage examples
4. Open issue on GitHub repository

---

**Deployment Checklist Status**: ⏸️ **Pending Git Push**
**Package Status**: ✅ **Ready for Deployment**
