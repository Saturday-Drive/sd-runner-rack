/**
 * Shared utility functions for the E2E Testing Toolkit
 */

const path = require('path');
const fs = require('fs-extra');
const chalk = require('chalk');
const ora = require('ora');

/**
 * Detect repository type based on package.json and repository URL
 * @param {string} cwd - Current working directory
 * @returns {Object} { type: 'core' | 'addon' | 'unknown', name: string, slug: string, path: string }
 */
async function detectRepositoryType(cwd = process.cwd()) {
  const packageJsonPath = path.join(cwd, 'package.json');

  try {
    if (await fs.pathExists(packageJsonPath)) {
      const packageJson = await fs.readJson(packageJsonPath);
      const name = packageJson.name || '';
      const repoUrl = packageJson.repository?.url || packageJson.repository || '';

      // Check if it's ninja-forms core
      if (name === 'ninja-forms' && repoUrl.includes('Saturday-Drive/ninja-forms')) {
        return {
          type: 'core',
          name: 'ninja-forms',
          slug: 'ninja-forms',
          path: cwd
        };
      }

      // Check if it's a ninja-forms addon (but exclude the toolkit itself)
      const isAddonByRepo = repoUrl.includes('Saturday-Drive/ninja-forms-');
      const isAddonByName = name.startsWith('ninja-forms-') ||
                            (name.startsWith('@ninja-forms/') && name !== '@ninja-forms/e2e-testing-toolkit');

      if (isAddonByRepo || isAddonByName) {
        let slug = '';
        if (repoUrl.includes('Saturday-Drive/')) {
          const match = repoUrl.match(/Saturday-Drive\/(ninja-forms-[^\/\.]+)/);
          slug = match ? match[1] : '';
        }
        if (!slug && name) {
          slug = name.replace('@ninja-forms/', '');
          if (!slug.startsWith('ninja-forms-')) {
            slug = 'ninja-forms-' + slug;
          }
        }

        return {
          type: 'addon',
          name: name || slug,
          slug: slug,
          path: cwd
        };
      }
    }
  } catch (error) {
    // Silent fail - return unknown type
  }

  return {
    type: 'unknown',
    name: '',
    slug: '',
    path: cwd
  };
}

/**
 * Download latest release from GitHub to local file
 * Uses GITHUB_TOKEN environment variable for authentication (required for private repos)
 * Checks cached version and only downloads if newer version available
 * @param {string} repo - Repository name
 * @param {string} owner - Repository owner (default: Saturday-Drive)
 * @param {string} cwd - Current working directory
 * @returns {string} Local file path (relative)
 */
async function downloadLatestRelease(repo, owner = 'Saturday-Drive', cwd = process.cwd()) {
  const spinner = ora(`Checking ${repo} release...`).start();

  try {
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;

    // Prepare headers with authentication
    const headers = {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };

    const githubToken = process.env.GITHUB_TOKEN;
    if (githubToken) {
      headers['Authorization'] = `Bearer ${githubToken}`;
      spinner.text = `Fetching ${repo} release info (authenticated)...`;
    } else {
      spinner.text = `Fetching ${repo} release info (unauthenticated - may fail for private repos)...`;
    }

    let response;
    try {
      response = await fetch(apiUrl, { headers });
    } catch (fetchError) {
      throw new Error(`Network error fetching release: ${fetchError.message}. Check your internet connection.`);
    }

    if (!response.ok) {
      if (response.status === 401) {
        throw new Error(
          `Authentication failed (401 Unauthorized).\n` +
          `   Your GITHUB_TOKEN is invalid or expired.\n` +
          `   Please update it: export GITHUB_TOKEN=your_new_token`
        );
      } else if (response.status === 404) {
        throw new Error(
          `Repository or release not found (404).\n` +
          `   Either the repo doesn't exist or GITHUB_TOKEN lacks access.\n` +
          `   Check: https://github.com/${owner}/${repo}/releases`
        );
      } else if (response.status === 403) {
        throw new Error(
          `Access forbidden (403).\n` +
          `   Your GITHUB_TOKEN may lack required permissions.\n` +
          `   Ensure it has 'repo' scope for private repositories.`
        );
      }
      throw new Error(`Failed to fetch release info: ${response.status} ${response.statusText}`);
    }

    const releaseData = await response.json();
    const latestVersion = releaseData.tag_name; // e.g., "1.1.24" or "v1.1.24"

    // Find ZIP asset
    const zipAsset = releaseData.assets.find(asset =>
      asset.name.endsWith('.zip') &&
      !asset.name.toLowerCase().includes('documentation') &&
      asset.name.includes('Failure-Reproduction-Plugin')
    );

    if (!zipAsset) {
      throw new Error('No plugin ZIP file found in latest release');
    }

    // Create cache directory
    const cacheDir = path.join(cwd, '.nf-e2e-cache');
    await fs.ensureDir(cacheDir);

    const versionFile = path.join(cacheDir, 'frp-version.txt');

    // Check if we have a cached version
    let cachedVersion = null;
    if (await fs.pathExists(versionFile)) {
      try {
        cachedVersion = (await fs.readFile(versionFile, 'utf8')).trim();
      } catch (error) {
        // Ignore read errors
      }
    }

    // If cached version matches latest, check if extracted plugin exists
    if (cachedVersion === latestVersion) {
      const extractedPluginPath = path.join(cacheDir, 'frp-extracted', 'Failure-Reproduction-Plugin');
      if (await fs.pathExists(extractedPluginPath)) {
        spinner.succeed(`Using cached ${repo} version ${latestVersion}`);
        return path.join('.nf-e2e-cache', 'frp-extracted', 'Failure-Reproduction-Plugin');
      }
    }

    // Need to download - either no cache, different version, or missing files
    if (cachedVersion && cachedVersion !== latestVersion) {
      spinner.text = `Updating ${repo} from ${cachedVersion} to ${latestVersion}...`;
    } else {
      spinner.text = `Downloading ${zipAsset.name}...`;
    }

    const localFilePath = path.join(cacheDir, zipAsset.name);

    // Download with authentication
    const downloadHeaders = {
      'Accept': 'application/octet-stream'
    };
    if (githubToken) {
      downloadHeaders['Authorization'] = `Bearer ${githubToken}`;
    }

    let downloadResponse;
    try {
      downloadResponse = await fetch(zipAsset.url, { headers: downloadHeaders });
    } catch (downloadError) {
      throw new Error(`Network error downloading asset: ${downloadError.message}. Check your internet connection.`);
    }

    if (!downloadResponse.ok) {
      throw new Error(`Failed to download asset: ${downloadResponse.status} ${downloadResponse.statusText}`);
    }

    // Write to file
    const buffer = await downloadResponse.arrayBuffer();
    await fs.writeFile(localFilePath, Buffer.from(buffer));

    spinner.text = `Downloaded ${zipAsset.name}, extracting...`;

    // Save version to cache file for future checks
    await fs.writeFile(versionFile, latestVersion);

    // Extract the ZIP file locally (wp-env has issues with ZIP permission in Docker)
    const extractDir = path.join(cacheDir, 'frp-extracted');

    // Remove old extraction if exists
    if (await fs.pathExists(extractDir)) {
      await fs.remove(extractDir);
    }

    await fs.ensureDir(extractDir);

    // Use Node's built-in unzip functionality
    const AdmZip = require('adm-zip');
    const zip = new AdmZip(localFilePath);
    zip.extractAllTo(extractDir, true);

    spinner.succeed(`Downloaded and extracted ${repo} version ${latestVersion}`);

    // Return relative path to extracted directory
    // This avoids wp-env permission issues with ZIP files in Docker
    return path.join('.nf-e2e-cache', 'frp-extracted', 'Failure-Reproduction-Plugin');

  } catch (error) {
    spinner.fail(`Failed to download ${repo} release`);
    console.log(chalk.yellow('\n⚠️  Could not download plugin from GitHub'));
    console.log(chalk.dim('   Error: ') + error.message);

    if (!process.env.GITHUB_TOKEN) {
      console.log(chalk.dim('\n   Set GITHUB_TOKEN environment variable for private repository access:'));
      console.log(chalk.cyan('   export GITHUB_TOKEN=your_token_here'));
      console.log(chalk.dim('   Find token in 1Password: nf-e2e-toolkit-access\n'));
    }

    throw error;
  }
}

/**
 * Detect package manager used in the current project
 * @param {string} cwd - Current working directory
 * @returns {string} Package manager name (yarn, npm, or pnpm)
 */
async function detectPackageManager(cwd = process.cwd()) {
  if (await fs.pathExists(path.join(cwd, 'yarn.lock'))) {
    return 'yarn';
  }
  if (await fs.pathExists(path.join(cwd, 'package-lock.json'))) {
    return 'npm';
  }
  if (await fs.pathExists(path.join(cwd, 'pnpm-lock.yaml'))) {
    return 'pnpm';
  }
  return 'yarn'; // Default
}

/**
 * Get the current installation source from package.json
 * @param {string} cwd - Current working directory
 * @returns {Object} { type: 'github' | 'npm' | 'local', spec: string, name: string }
 */
async function getInstallationSource(cwd = process.cwd()) {
  const packageJsonPath = path.join(cwd, 'package.json');

  if (!await fs.pathExists(packageJsonPath)) {
    throw new Error('No package.json found in current directory');
  }

  const packageJson = await fs.readJson(packageJsonPath);
  const devDeps = packageJson.devDependencies || {};
  const deps = packageJson.dependencies || {};

  // Check both dependencies and devDependencies
  const toolkitDep = devDeps['@ninja-forms/e2e-testing-toolkit'] ||
                     deps['@ninja-forms/e2e-testing-toolkit'] ||
                     devDeps['nf-e2e-testing-toolkit'] ||
                     deps['nf-e2e-testing-toolkit'];

  if (!toolkitDep) {
    throw new Error('nf-e2e-testing-toolkit is not installed in this project');
  }

  // Determine source type
  if (toolkitDep.includes('github:') || toolkitDep.includes('Saturday-Drive/')) {
    return {
      type: 'github',
      spec: 'github:Saturday-Drive/nf-e2e-testing-toolkit',
      name: '@ninja-forms/e2e-testing-toolkit'
    };
  } else if (toolkitDep.startsWith('file:')) {
    return {
      type: 'local',
      spec: toolkitDep,
      name: '@ninja-forms/e2e-testing-toolkit'
    };
  } else {
    return {
      type: 'npm',
      spec: 'latest',
      name: '@ninja-forms/e2e-testing-toolkit'
    };
  }
}

/**
 * Get toolkit package version from node_modules
 * @param {string} cwd - Current working directory
 * @returns {string|null} Version string or null if not found
 */
async function getToolkitVersion(cwd = process.cwd()) {
  const possiblePaths = [
    path.join(cwd, 'node_modules', '@ninja-forms', 'e2e-testing-toolkit', 'package.json'),
    path.join(cwd, 'node_modules', 'nf-e2e-testing-toolkit', 'package.json')
  ];

  for (const pkgPath of possiblePaths) {
    if (await fs.pathExists(pkgPath)) {
      const pkg = await fs.readJson(pkgPath);
      return pkg.version;
    }
  }

  return null;
}

/**
 * Validate plugin cache and check if it needs to be refreshed
 * @param {string} repo - Repository name
 * @param {string} owner - Repository owner (default: Saturday-Drive)
 * @param {string} cwd - Current working directory
 * @returns {Promise<Object>} { isValid: boolean, cachedVersion: string|null, latestVersion: string|null, needsUpdate: boolean }
 */
async function validatePluginCache(repo, owner = 'Saturday-Drive', cwd = process.cwd()) {
  try {
    const cacheDir = path.join(cwd, '.nf-e2e-cache');
    const versionFile = path.join(cacheDir, 'frp-version.txt');

    // Check if cache directory and version file exist
    if (!await fs.pathExists(cacheDir) || !await fs.pathExists(versionFile)) {
      return {
        isValid: false,
        cachedVersion: null,
        latestVersion: null,
        needsUpdate: true,
        reason: 'No cache found'
      };
    }

    // Read cached version
    const cachedVersion = (await fs.readFile(versionFile, 'utf8')).trim();

    // Verify extracted plugin exists
    const extractedPluginPath = path.join(cacheDir, 'frp-extracted', 'Failure-Reproduction-Plugin');
    if (!await fs.pathExists(extractedPluginPath)) {
      return {
        isValid: false,
        cachedVersion,
        latestVersion: null,
        needsUpdate: true,
        reason: 'Cached plugin files missing'
      };
    }

    // Fetch latest version from GitHub
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
    const headers = {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };

    const githubToken = process.env.GITHUB_TOKEN;
    if (githubToken) {
      headers['Authorization'] = `Bearer ${githubToken}`;
    }

    const response = await fetch(apiUrl, { headers });

    if (!response.ok) {
      // If we can't check latest version, assume cache is valid if files exist
      return {
        isValid: true,
        cachedVersion,
        latestVersion: null,
        needsUpdate: false,
        reason: 'Cannot verify latest version (using cached)'
      };
    }

    const releaseData = await response.json();
    const latestVersion = releaseData.tag_name;

    // Compare versions
    const needsUpdate = cachedVersion !== latestVersion;

    return {
      isValid: !needsUpdate,
      cachedVersion,
      latestVersion,
      needsUpdate,
      reason: needsUpdate ? `Update available: ${cachedVersion} → ${latestVersion}` : 'Cache is up to date'
    };

  } catch (error) {
    // If validation fails, assume cache needs update
    return {
      isValid: false,
      cachedVersion: null,
      latestVersion: null,
      needsUpdate: true,
      reason: `Validation failed: ${error.message}`
    };
  }
}

/**
 * Check if build cache is stale based on dependency changes
 * @param {string} cwd - Current working directory
 * @returns {Promise<Object>} { isStale: boolean, reason: string }
 */
async function validateBuildCache(cwd = process.cwd()) {
  const cacheFile = path.join(cwd, '.build-cache-hash');
  const packageJsonPath = path.join(cwd, 'package.json');
  const yarnLockPath = path.join(cwd, 'yarn.lock');

  try {
    // If no package.json, build cache not applicable
    if (!await fs.pathExists(packageJsonPath)) {
      return { isStale: false, reason: 'No package.json found' };
    }

    // Check if cache hash file exists
    if (!await fs.pathExists(cacheFile)) {
      return { isStale: true, reason: 'No build cache found' };
    }

    const cachedHash = (await fs.readFile(cacheFile, 'utf8')).trim();

    // Calculate new hash including package.json and yarn.lock (dependencies matter!)
    const { createHash } = require('crypto');
    const hash = createHash('md5');

    // Hash source files
    const { execaSync } = require('execa');
    try {
      const srcFiles = execaSync('find', [
        '.', '-name', '*.js', '-o', '-name', '*.jsx', '-o',
        '-name', '*.ts', '-o', '-name', '*.tsx', '-o',
        '-name', '*.scss', '-o', '-name', '*.css'
      ], {
        cwd,
        stdio: 'pipe',
        reject: false
      }).stdout;

      hash.update(srcFiles);
    } catch (findError) {
      // Fallback: just hash package.json and yarn.lock
    }

    // Hash package.json (dependencies)
    if (await fs.pathExists(packageJsonPath)) {
      const packageJson = await fs.readFile(packageJsonPath, 'utf8');
      hash.update(packageJson);
    }

    // Hash yarn.lock (locked dependencies)
    if (await fs.pathExists(yarnLockPath)) {
      const yarnLock = await fs.readFile(yarnLockPath, 'utf8');
      hash.update(yarnLock);
    }

    const currentHash = hash.digest('hex');

    if (cachedHash !== currentHash) {
      return {
        isStale: true,
        reason: 'Source files or dependencies changed'
      };
    }

    return { isStale: false, reason: 'Build cache is up to date' };

  } catch (error) {
    return {
      isStale: true,
      reason: `Cache validation failed: ${error.message}`
    };
  }
}

module.exports = {
  detectRepositoryType,
  downloadLatestRelease,
  detectPackageManager,
  getInstallationSource,
  getToolkitVersion,
  validatePluginCache,
  validateBuildCache
};
