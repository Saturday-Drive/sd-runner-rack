#!/usr/bin/env node

/**
 * Start command - Start WordPress environment with configuration
 *
 * Smart detection:
 * - If in ninja-forms core repo: install current branch/code as plugin
 * - If in ninja-forms addon repo: install latest NF core + current addon branch/code
 * - Otherwise: install latest NF core
 */

const path = require('path');
const fs = require('fs-extra');
const chalk = require('chalk');
const ora = require('ora');
const execa = require('execa');
const https = require('https');
const http = require('http');
const { detectRepositoryType, downloadLatestRelease, validatePluginCache } = require('../lib');

/**
 * Download a file from URL with optional authentication
 * @param {string} url - URL to download from
 * @param {string} destPath - Destination file path
 * @param {string|null} token - GitHub token for authentication
 * @returns {Promise<boolean>} Success status
 */
async function downloadFile(url, destPath, token = null) {
  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    const headers = {
      'User-Agent': 'nf-e2e-testing-toolkit',
      'Accept': 'application/vnd.github+json',
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const request = protocol.get(url, { headers }, (response) => {
      // Handle redirects (GitHub API sends 302 to a pre-signed download URL)
      if (response.statusCode === 302 || response.statusCode === 301) {
        // Don't forward auth token to redirect — the URL is pre-signed
        downloadFile(response.headers.location, destPath, null)
          .then(resolve)
          .catch(reject);
        return;
      }

      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}: ${response.statusMessage}`));
        return;
      }

      const fileStream = fs.createWriteStream(destPath);
      response.pipe(fileStream);

      fileStream.on('finish', () => {
        fileStream.close();
        resolve(true);
      });

      fileStream.on('error', (err) => {
        fs.unlink(destPath, () => {}); // Delete partial file
        reject(err);
      });
    });

    request.on('error', reject);
    request.setTimeout(120000, () => {
      request.destroy();
      reject(new Error('Download timeout'));
    });
  });
}

/**
 * Sync test data config from nf-e2e-test-data repository
 * Downloads directly from GitHub using GITHUB_TOKEN for authentication
 * Works both locally (with token) and in CI environments
 *
 * @param {string} cwd - Current working directory
 * @param {object} spinner - Ora spinner for progress updates
 * @returns {Promise<boolean>} Success status
 */
async function syncTestDataConfig(cwd, spinner) {
  const configDir = path.join(cwd, '.nf-e2e', 'plugins', 'nf-e2e-data-generator', 'src', 'Config');
  const tempZip = path.join(cwd, '.nf-e2e', 'nf-e2e-test-data.zip');
  const tempExtract = path.join(cwd, '.nf-e2e', 'nf-e2e-test-data-extract');

  // Resolve GitHub token: env var first, then gh CLI auth
  let githubToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

  if (!githubToken) {
    // Try to get token from gh CLI (works for local devs with `gh auth login`)
    try {
      const ghResult = await execa('gh', ['auth', 'token'], { reject: false, stdio: 'pipe' });
      if (ghResult.exitCode === 0 && ghResult.stdout.trim()) {
        githubToken = ghResult.stdout.trim();
        spinner.text = 'Using gh CLI authentication...';
      }
    } catch {
      // gh CLI not available — continue without token
    }
  }

  if (!githubToken) {
    spinner.text = 'No GitHub authentication found — private repo download will fail';
    spinner.text += '\n   Set GITHUB_TOKEN, GH_TOKEN, or run: gh auth login';
  }

  // Use the GitHub API endpoint — more reliable with GitHub App installation tokens
  const zipUrl = 'https://api.github.com/repos/Saturday-Drive/nf-e2e-test-data/zipball/main';

  try {
    // Ensure temp directory exists
    await fs.ensureDir(path.dirname(tempZip));

    // Download ZIP archive
    spinner.text = 'Downloading test data repository...';
    await downloadFile(zipUrl, tempZip, githubToken);

    // Extract ZIP
    spinner.text = 'Extracting test data...';
    await fs.ensureDir(tempExtract);

    // Use unzip command (available on most systems)
    const unzipResult = await execa('unzip', ['-o', '-q', tempZip, '-d', tempExtract], {
      reject: false,
      stdio: 'pipe'
    });

    if (unzipResult.exitCode !== 0) {
      // Try with tar as fallback (for systems without unzip)
      await execa('tar', ['-xzf', tempZip, '-C', tempExtract], {
        reject: false,
        stdio: 'pipe'
      });
    }

    // Find extracted folder
    // API zipball: Saturday-Drive-nf-e2e-test-data-{sha}
    // Archive URL: nf-e2e-test-data-main
    const extractedDirs = await fs.readdir(tempExtract);
    const extractedFolder = extractedDirs.find(d => d.includes('nf-e2e-test-data'));

    if (!extractedFolder) {
      throw new Error('Could not find extracted test data folder');
    }

    const sourceDir = path.join(tempExtract, extractedFolder);

    // Create config directory and copy contents
    spinner.text = 'Installing test data config...';
    await fs.ensureDir(configDir);
    await fs.copy(sourceDir, configDir, { overwrite: true });

    // Cleanup temp files
    await fs.remove(tempZip);
    await fs.remove(tempExtract);

    return true;
  } catch (error) {
    // Cleanup on failure
    await fs.remove(tempZip).catch(() => {});
    await fs.remove(tempExtract).catch(() => {});

    // Always log the error so CI failures are diagnosable
    console.error(chalk.dim(`\n   Sync error: ${error.message}`));

    return false;
  }
}

/**
 * Detect if wp-env is running for this specific project
 * @param {string} projectHash - MD5 hash of the project directory
 * @returns {Promise<Object>} { isRunning: boolean, containers: Array, developmentPort: number|null, testsPort: number|null }
 */
async function detectRunningWpEnv(projectHash) {
  try {
    // Find containers for this specific project using the hash
    const { stdout } = await execa('docker', [
      'ps',
      '--format', '{{.ID}}\t{{.Names}}\t{{.Ports}}',
      '--filter', `name=${projectHash}`
    ], {
      stdio: 'pipe',
      reject: false
    });

    if (!stdout.trim()) {
      return { isRunning: false, containers: [], developmentPort: null, testsPort: null };
    }

    const containers = stdout.trim().split('\n').map(line => {
      const [id, name, ports] = line.split('\t');
      return { id, name, ports };
    });

    // Extract ports from container names (wp-env uses container naming like: <hash>-wordpress-1)
    // Port info is in format like: "0.0.0.0:8962->80/tcp"
    let developmentPort = null;
    let testsPort = null;

    for (const container of containers) {
      // Development environment typically has port mapping like 8962->80
      // Tests environment typically has port mapping like 8963->80
      const portMatch = container.ports.match(/0\.0\.0\.0:(\d+)->80/);
      if (portMatch) {
        const port = parseInt(portMatch[1]);

        // Development container usually has "wordpress" in name (not "tests")
        if (container.name.includes('wordpress') && !container.name.includes('tests')) {
          developmentPort = port;
        } else if (container.name.includes('tests')) {
          testsPort = port;
        }
      }
    }

    return {
      isRunning: containers.length > 0,
      containers,
      developmentPort,
      testsPort
    };
  } catch (error) {
    // Docker not available or other error - assume not running
    return { isRunning: false, containers: [], developmentPort: null, testsPort: null };
  }
}

async function start(options = {}) {
  const cwd = process.cwd();

  console.log(chalk.bold('\n🚀 Starting WordPress Environment\n'));

  // Detect repository type
  const repoInfo = await detectRepositoryType(cwd);

  // Read existing config if it exists to preserve setup choices
  const wpEnvPath = path.join(cwd, '.wp-env.json');
  let existingConfig = {};
  if (await fs.pathExists(wpEnvPath)) {
    existingConfig = await fs.readJson(wpEnvPath);
  }

  // Determine values using precedence: CLI options → Existing config → Defaults
  // IMPORTANT: Only use CLI option if explicitly provided, otherwise preserve setup config
  let phpVersion;
  if (options.php) {
    phpVersion = options.php; // Explicit CLI override
  } else if (existingConfig.phpVersion !== undefined) {
    phpVersion = existingConfig.phpVersion; // From setup
  } else {
    phpVersion = '8.2'; // Default fallback
  }

  let wpVersion;
  if (options.wp) {
    // Explicit CLI override - map 'current' to 'latest' for backwards compatibility
    wpVersion = options.wp === 'current' ? 'latest' : options.wp;
  } else if (existingConfig.core !== undefined) {
    wpVersion = existingConfig.core === null ? 'latest' : existingConfig.core; // From setup
  } else {
    wpVersion = 'latest'; // Default fallback
  }

  // Determine theme with same precedence logic
  // Note: wp-env expects themes as array with "WordPress/theme-slug" format
  let theme;
  let themeFullPath;
  if (options.theme) {
    theme = options.theme; // Explicit CLI override (just the slug)
    themeFullPath = `WordPress/${theme}`;
  } else if (existingConfig.themes && existingConfig.themes.length > 0) {
    themeFullPath = existingConfig.themes[0]; // From setup (e.g., "WordPress/twentytwentythree")
    // Extract just the theme name for display (remove "WordPress/" prefix if present)
    theme = themeFullPath.replace(/^WordPress\//, '');
  } else {
    theme = 'twentytwentyfive'; // Default fallback (for display)
    themeFullPath = `WordPress/${theme}`;
  }

  const includeFRP = options.frp !== false;
  const shouldClean = options.clean !== false; // Default to true unless --no-clean is passed

  // Display repository detection result
  if (repoInfo.type === 'core') {
    console.log(chalk.bold('📦 Detected: ') + chalk.green('Ninja Forms Core Repository'));
    console.log(chalk.dim(`   Will install current code as Ninja Forms plugin`));
  } else if (repoInfo.type === 'addon') {
    console.log(chalk.bold('📦 Detected: ') + chalk.cyan(`Ninja Forms Add-on: ${repoInfo.slug}`));
    console.log(chalk.dim(`   Will install latest Ninja Forms core + current add-on code`));
  } else {
    console.log(chalk.bold('📦 Repository: ') + chalk.yellow('Unknown / External'));
    console.log(chalk.dim(`   Will install latest Ninja Forms core only`));
  }
  console.log('');

  console.log(chalk.bold('Configuration:'));

  // Determine source of each setting
  const phpSource = options.php ? '(CLI override)' : (existingConfig.phpVersion ? '(from setup)' : '(default)');
  const wpSource = options.wp ? '(CLI override)' : (existingConfig.core !== undefined ? '(from setup)' : '(default)');
  const themeSource = options.theme ? '(CLI override)' : (existingConfig.themes && existingConfig.themes.length > 0 ? '(from setup)' : '(default)');

  console.log(`  PHP: ${chalk.cyan(phpVersion)} ${chalk.dim(phpSource)}`);
  console.log(`  WordPress: ${chalk.cyan(wpVersion)} ${chalk.dim(wpSource)}`);
  console.log(`  Theme: ${chalk.cyan(theme)} ${chalk.dim(themeSource)}`);
  console.log(`  FRP: ${chalk.cyan(includeFRP ? 'Yes' : 'No')}`);
  console.log(`  Clean Start: ${chalk.cyan(shouldClean ? 'Yes' : 'No (keeping existing)')}`);
  console.log('');

  try {
    // Use existing config or create new
    let wpEnvConfig = existingConfig;

    if (Object.keys(existingConfig).length > 0) {
      console.log(chalk.green('✓ Using existing .wp-env.json configuration'));
      console.log(chalk.dim('   (Preserving your setup choices)'));
    } else {
      console.log(chalk.yellow('⚠️  No .wp-env.json found, creating new configuration...'));
      wpEnvConfig = {};
    }

    // Build the plugins array based on repository type
    const plugins = [];

    if (repoInfo.type === 'core') {
      // Ninja Forms core: install current directory as the plugin
      console.log(chalk.cyan('   → Installing current Ninja Forms core code from: .'));
      plugins.push('.');
    } else if (repoInfo.type === 'addon') {
      // Addon: install latest Ninja Forms core + current addon
      console.log(chalk.cyan('   → Installing latest Ninja Forms core'));
      plugins.push('https://downloads.wordpress.org/plugin/ninja-forms.zip');
      console.log(chalk.cyan(`   → Installing current add-on code (${repoInfo.slug}) from: .`));
      plugins.push('.');
    } else {
      // Unknown: just install latest Ninja Forms
      console.log(chalk.cyan('   → Installing latest Ninja Forms core'));
      plugins.push('https://downloads.wordpress.org/plugin/ninja-forms.zip');

      // Add custom plugin if specified via --plugin option
      if (options.plugin) {
        console.log(chalk.cyan(`   → Installing custom plugin from: ${options.plugin}`));
        plugins.push(options.plugin);
      }
    }

    // Note: FRP will be downloaded AFTER cleanup to avoid it being deleted

    // Update wp-env config - only update what's explicitly requested via options
    // Preserve existing settings from setup unless overridden

    // Only update PHP version if explicitly specified via CLI
    if (options.php) {
      wpEnvConfig.phpVersion = phpVersion;
    } else if (wpEnvConfig.phpVersion === undefined) {
      // Only set default if nothing exists
      wpEnvConfig.phpVersion = phpVersion;
    }
    // Otherwise keep existing value from setup

    // Only update core version if explicitly specified via CLI
    if (options.wp) {
      // wp-env expects null for latest WordPress version, not "latest"
      wpEnvConfig.core = wpVersion === 'latest' ? null : wpVersion;
    } else if (wpEnvConfig.core === undefined) {
      // Only set default if nothing exists (undefined means never set)
      wpEnvConfig.core = wpVersion === 'latest' ? null : wpVersion;
    }
    // Otherwise keep existing value from setup (could be null for "latest" or a specific version)

    // Only update themes if explicitly specified via CLI
    if (options.theme) {
      wpEnvConfig.themes = [themeFullPath];
    } else if (!wpEnvConfig.themes || wpEnvConfig.themes.length === 0) {
      // Only set default if nothing exists
      wpEnvConfig.themes = [themeFullPath];
    }
    // Otherwise keep existing themes array from setup (already in "WordPress/slug" format)

    // Remove any existing FRP references from plugins array (zip files or old extracted paths)
    if (wpEnvConfig.plugins) {
      wpEnvConfig.plugins = wpEnvConfig.plugins.filter(p =>
        !(typeof p === 'string' && (
          p.includes('Failure-Reproduction') ||
          p.includes('.nf-e2e-cache') ||
          p.includes('frp-extracted') ||
          p.includes('frp')
        ))
      );
    }

    // Set the base plugins array (FRP will be added after cleanup)
    wpEnvConfig.plugins = [...plugins];

    // Merge config section - don't overwrite, just ensure debug settings
    if (!wpEnvConfig.config) {
      wpEnvConfig.config = {};
    }

    // Only set debug options if not already configured
    if (wpEnvConfig.config.WP_DEBUG === undefined) {
      wpEnvConfig.config.WP_DEBUG = true;
    }
    if (wpEnvConfig.config.WP_DEBUG_LOG === undefined) {
      wpEnvConfig.config.WP_DEBUG_LOG = true;
    }
    if (wpEnvConfig.config.WP_DEBUG_DISPLAY === undefined) {
      wpEnvConfig.config.WP_DEBUG_DISPLAY = false;
    }
    if (wpEnvConfig.config.SCRIPT_DEBUG === undefined) {
      wpEnvConfig.config.SCRIPT_DEBUG = true;
    }

    // Calculate project hash for this directory (same way wp-env does it)
    // This is used to identify project-specific containers, cache, and assign unique ports
    const crypto = require('crypto');
    const projectHash = crypto.createHash('md5').update(cwd).digest('hex');

    // Check if wp-env is already running for THIS PROJECT
    const runningEnv = await detectRunningWpEnv(projectHash);

    // Assign unique ports based on project hash to enable multiple environments
    // Convert first 4 chars of hash to number, use modulo to get offset from base port
    const hashNumber = parseInt(projectHash.substring(0, 4), 16);
    const portOffset = (hashNumber % 100) * 2; // Offset in multiples of 2 (dev + test ports)
    let developmentPort = 8888 + portOffset;
    let testsPort = 8889 + portOffset;

    // If environment is already running, detect and use existing ports (unless --clean)
    if (runningEnv.isRunning && !shouldClean) {
      if (runningEnv.developmentPort) {
        developmentPort = runningEnv.developmentPort;
        console.log(chalk.green(`✓ Environment already running on port ${developmentPort}`));
      }
      if (runningEnv.testsPort) {
        testsPort = runningEnv.testsPort;
      }
      console.log(chalk.dim(`   Detected running containers: ${runningEnv.containers.length}`));
    } else if (runningEnv.isRunning && shouldClean) {
      // Environment is running but we're doing a clean start
      console.log(chalk.yellow(`⚠️  Environment already running on port ${runningEnv.developmentPort || 'unknown'}`));
      console.log(chalk.dim(`   Will stop and restart on port ${developmentPort}`));
    }

    // Set port configuration for this specific project
    wpEnvConfig.env = {
      development: {
        port: developmentPort
      },
      tests: {
        port: testsPort
      }
    };

    console.log(chalk.dim(`   Configured ports: ${developmentPort} (dev), ${testsPort} (tests)`));

    // Note: Config will be written AFTER FRP download (so we don't lose FRP if download fails)

    // Clean up existing environment for pristine start (unless --no-clean is used)
    if (shouldClean) {
      const cleanupSpinner = ora('Cleaning WordPress environment...').start();
      try {

        // Stop existing wp-env first
        await execa('npx', ['@wordpress/env', 'stop'], { cwd, reject: false, stdio: 'pipe' });
        cleanupSpinner.text = 'Stopped wp-env...';

        // Wait a moment for containers to fully stop
        await new Promise(resolve => setTimeout(resolve, 2000));

        // Force stop any remaining Docker containers for THIS PROJECT ONLY
        // wp-env creates containers with hash-based names from the directory path
        try {

          // Find only containers for this specific project
          const { stdout } = await execa('docker', ['ps', '-a', '--format', '{{.ID}}', '--filter', `name=${projectHash}`], {
            stdio: 'pipe',
            reject: false
          });

          if (stdout.trim()) {
            const containerIds = stdout.trim().split('\n').filter(id => id);
            if (containerIds.length > 0) {
              cleanupSpinner.text = `Stopping ${containerIds.length} Docker container(s) for this project...`;
              // Force stop project-specific containers
              await execa('docker', ['stop', ...containerIds], { stdio: 'pipe', reject: false, timeout: 15000 });
              // Remove them
              await execa('docker', ['rm', '-f', ...containerIds], { stdio: 'pipe', reject: false });
              cleanupSpinner.text = 'Stopped and removed project containers...';
            }
          }
        } catch (dockerError) {
          // Docker commands failed, but continue
          cleanupSpinner.text = 'Could not clean Docker containers (continuing anyway)...';
        }

        // Use wp-env clean all to clean databases and reset WordPress
        // Note: wp-env destroy requires interactive confirmation, so we use clean all instead
        await execa('npx', ['@wordpress/env', 'clean', 'all'], { cwd, reject: false, stdio: 'pipe' });
        cleanupSpinner.text = 'Cleaned databases...';

        // Remove wp-env cache for THIS PROJECT ONLY to force fresh configuration load
        // This ensures old plugin paths (like ZIP files) don't persist
        // wp-env uses project-specific subdirectories: ~/wp-env/{project-hash}/
        const wpEnvProjectCacheDir = path.join(require('os').homedir(), 'wp-env', projectHash);

        if (await fs.pathExists(wpEnvProjectCacheDir)) {
          try {
            await fs.remove(wpEnvProjectCacheDir);
            cleanupSpinner.text = 'Removed project wp-env cache...';
          } catch (wpEnvError) {
            // If permission issue, try with elevated permissions
            if (wpEnvError.code === 'EACCES' || wpEnvError.code === 'EPERM') {
              try {
                const isCI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';
                const sudoStdio = isCI ? 'pipe' : 'inherit';
                await execa('sudo', ['rm', '-rf', wpEnvProjectCacheDir], { stdio: sudoStdio, timeout: 10000, reject: false });
                cleanupSpinner.text = 'Removed project wp-env cache with elevated permissions...';
              } catch (sudoError) {
                // Continue without removing - will warn user
                cleanupSpinner.text = 'Could not remove project wp-env cache (may cause issues)...';
              }
            }
          }
        }

        // Remove local cache if it exists (will be recreated)
        const cacheDir = path.join(cwd, '.nf-e2e-cache');
        if (await fs.pathExists(cacheDir)) {
          try {
            // Try normal removal first
            await fs.remove(cacheDir);
            cleanupSpinner.text = 'Removed local cache...';
          } catch (removeError) {
            // If permission denied, try various strategies
            if (removeError.code === 'EACCES' || removeError.code === 'EPERM') {
              cleanupSpinner.text = 'Permission issue detected, trying alternative methods...';

              // Strategy 1: Try chmod first, then remove (works in CI with passwordless sudo)
              try {
                await execa('chmod', ['-R', '777', cacheDir], { stdio: 'pipe', reject: false });
                await fs.remove(cacheDir);
                cleanupSpinner.text = 'Removed local cache after fixing permissions...';
              } catch (chmodError) {
                // Strategy 2: Try with sudo (works in GitHub Actions - passwordless)
                try {
                  cleanupSpinner.text = 'Removing local cache with elevated permissions...';
                  await execa('sudo', ['rm', '-rf', cacheDir], { stdio: 'pipe', timeout: 5000 });
                  cleanupSpinner.text = 'Removed local cache with elevated permissions...';
                } catch (sudoError) {
                  // Strategy 3: Try sudo chmod + normal remove
                  try {
                    await execa('sudo', ['chmod', '-R', '777', cacheDir], { stdio: 'pipe', timeout: 5000, reject: false });
                    await fs.remove(cacheDir);
                    cleanupSpinner.text = 'Removed local cache after sudo chmod...';
                  } catch (finalError) {
                    // Give up but don't fail - just warn
                    throw new Error(`Could not remove cache directory. Please run: sudo rm -rf ${cacheDir}`);
                  }
                }
              }
            } else {
              throw removeError;
            }
          }
        }

        cleanupSpinner.succeed('Environment cleaned - ready for fresh start');
      } catch (error) {
        // Don't fail if cleanup has issues - just warn
        cleanupSpinner.warn('Cleanup completed with warnings');
        console.log(chalk.dim(`   ${error.message}`));
        console.log(chalk.yellow('\n   Tip: If you encounter permission errors, try:'));
        console.log(chalk.cyan(`   sudo rm -rf ${path.join(cwd, '.nf-e2e-cache')}`));
        console.log(chalk.cyan(`   sudo rm -rf ~/wp-env\n`));
      }
    } else {
      console.log(chalk.yellow('⚠️  Skipping cleanup - keeping existing environment'));
      console.log(chalk.dim('   Using --no-clean flag'));

      // If environment is already running, skip the start command later
      if (runningEnv.isRunning) {
        console.log(chalk.green('✓ Using existing running environment'));
        console.log(chalk.dim(`   ${runningEnv.containers.length} container(s) already running`));
      }
    }

    // Install NF E2E Data Generator plugin after cleanup (so it doesn't get deleted)
    let e2eDataGeneratorInstalled = false;

    if (includeFRP) {
      try {
        // Create plugin directory in .nf-e2e/plugins/
        const e2ePluginDir = path.join(cwd, '.nf-e2e', 'plugins', 'nf-e2e-data-generator');
        await fs.ensureDir(e2ePluginDir);

        // Copy the plugin file from toolkit templates
        const toolkitPath = path.dirname(__dirname);
        const sourcePlugin = path.join(toolkitPath, 'templates', 'nf-e2e-data-generator.php');
        const destPlugin = path.join(e2ePluginDir, 'nf-e2e-data-generator.php');

        if (await fs.pathExists(sourcePlugin)) {
          await fs.copy(sourcePlugin, destPlugin);

          // Add plugin to wp-env config
          wpEnvConfig.plugins.push('./.nf-e2e/plugins/nf-e2e-data-generator');
          e2eDataGeneratorInstalled = true;
          console.log(chalk.green('✓ NF E2E Data Generator plugin installed'));
        } else {
          console.log(chalk.yellow('⚠️  NF E2E Data Generator template not found in toolkit'));
        }
      } catch (error) {
        console.log(chalk.yellow('⚠️  Failed to install NF E2E Data Generator'));
        console.log(chalk.dim(`   Error: ${error.message}`));
      }
    } else {
      console.log(chalk.dim('   Skipping E2E Data Generator (--no-frp flag)'));
    }

    // Write final config (with or without FRP based on download success)
    await fs.writeJson(wpEnvPath, wpEnvConfig, { spaces: 2 });
    console.log(chalk.green('✓ Configuration file written'));

    // Start wp-env with fresh configuration (or skip if already running with --no-clean)
    if (runningEnv.isRunning && !shouldClean) {
      console.log(chalk.green('✓ Environment already running - skipping start'));
    } else {
      const startSpinner = ora('Starting WordPress environment...').start();
      try {
        await execa('npx', ['@wordpress/env', 'start'], {
          cwd,
          stdio: 'pipe'
        });
        startSpinner.succeed('WordPress environment started');
      } catch (error) {
        startSpinner.fail('Failed to start WordPress environment');
        console.error(chalk.red('\n❌ Error:'), error.message);
        process.exit(1);
      }
    }

    // Ports were already assigned during configuration (lines 209-224)
    // No need to detect - we configured them explicitly in .wp-env.json
    console.log(chalk.green(`✓ Ports configured - Development: ${chalk.cyan(developmentPort)}, Tests: ${chalk.cyan(testsPort)}`));

    // Update Cypress configuration with detected ports and repository information
    const cypressConfigPath = path.join(cwd, 'cypress.config.js');
    if (await fs.pathExists(cypressConfigPath)) {
      const cypressSpinner = ora('Updating Cypress configuration...').start();

      try {
        let cypressConfigContent = await fs.readFile(cypressConfigPath, 'utf8');

        // Extract repository owner and name from URL
        let repoOwner = 'Saturday-Drive';
        let repoName = '';

        if (repoInfo.type === 'core' || repoInfo.type === 'addon') {
          const packageJsonPath = path.join(cwd, 'package.json');
          if (await fs.pathExists(packageJsonPath)) {
            const packageJson = await fs.readJson(packageJsonPath);
            const repoUrl = packageJson.repository?.url || packageJson.repository || '';

            // Extract from URL like: https://github.com/Saturday-Drive/ninja-forms
            const match = repoUrl.match(/github\.com[:/]([^/]+)\/([^/\.]+)/);
            if (match) {
              repoOwner = match[1];
              repoName = match[2];
            }
          }
        }

        // Get GITHUB_TOKEN from environment
        const githubToken = process.env.GITHUB_TOKEN || '';

        // Update base URL with detected port in both baseUrl and env.wp_site.url
        cypressConfigContent = cypressConfigContent.replace(
          /baseUrl: 'http:\/\/localhost:\d+'/,
          `baseUrl: 'http://localhost:${developmentPort}'`
        );

        cypressConfigContent = cypressConfigContent.replace(
          /url: 'http:\/\/localhost:\d+'/,
          `url: 'http://localhost:${developmentPort}'`
        );

        // Replace the empty values with detected data
        cypressConfigContent = cypressConfigContent.replace(
          /pluginSlug: '[^']*',/,
          `pluginSlug: '${repoInfo.slug || ''}',`
        );

        cypressConfigContent = cypressConfigContent.replace(
          /currentRepo: '[^']*',/,
          `currentRepo: '${repoOwner}/${repoName}',`
        );

        cypressConfigContent = cypressConfigContent.replace(
          /GITHUB_TOKEN: '[^']*',/,
          `GITHUB_TOKEN: '${githubToken}',`
        );

        await fs.writeFile(cypressConfigPath, cypressConfigContent, 'utf8');
        cypressSpinner.succeed(`Cypress configured - Base URL: ${chalk.cyan(`http://localhost:${developmentPort}`)}`);
      } catch (error) {
        cypressSpinner.warn('Could not update Cypress configuration');
      }
    }

    // Activate plugins based on repository type
    const activateSpinner = ora('Activating plugins...').start();
    try {
      // Always activate Ninja Forms core
      await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'plugin', 'activate', 'ninja-forms'], {
        cwd,
        reject: false
      });
      activateSpinner.text = 'Ninja Forms core activated';

      // Activate addon if in addon repository
      if (repoInfo.type === 'addon' && repoInfo.slug) {
        await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'plugin', 'activate', repoInfo.slug], {
          cwd,
          reject: false
        });
        activateSpinner.text = `Activated: ninja-forms, ${repoInfo.slug}`;
      }

      // Activate E2E Data Generator if included
      if (includeFRP && e2eDataGeneratorInstalled) {
        await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'plugin', 'activate', 'nf-e2e-data-generator'], {
          cwd,
          reject: false
        });
        activateSpinner.text = activateSpinner.text + ', nf-e2e-data-generator';
      }

      activateSpinner.succeed('Plugins activated successfully');
    } catch (error) {
      activateSpinner.warn('Some plugins may not have activated');
    }

    // Set permalink structure to "Post Name"
    const permalinkSpinner = ora('Configuring permalinks...').start();
    try {
      await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'rewrite', 'structure', '/%postname%/'], {
        cwd,
        reject: false,
        stdio: 'pipe'
      });

      // Flush rewrite rules to ensure they take effect
      await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'rewrite', 'flush'], {
        cwd,
        reject: false,
        stdio: 'pipe'
      });

      permalinkSpinner.succeed('Permalinks set to "Post Name" structure');
    } catch (error) {
      permalinkSpinner.warn('Could not configure permalinks');
    }

    // Activate the configured theme
    const themeSpinner = ora('Activating theme...').start();
    try {
      // Extract just the theme slug (remove WordPress/ prefix if present)
      const themeSlug = theme;

      await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'theme', 'activate', themeSlug], {
        cwd,
        reject: false,
        stdio: 'pipe'
      });

      themeSpinner.succeed(`Theme activated: ${chalk.cyan(themeSlug)}`);
    } catch (error) {
      themeSpinner.warn(`Could not activate theme: ${theme}`);
    }

    // Sync config and generate test data if E2E Data Generator is installed
    if (e2eDataGeneratorInstalled) {
      const syncSpinner = ora('Syncing test data config from nf-e2e-test-data repository...').start();
      try {
        // Download test data from GitHub directly in Node.js (has access to GITHUB_TOKEN)
        const configSynced = await syncTestDataConfig(cwd, syncSpinner);

        if (configSynced) {
          syncSpinner.succeed('Test data config synced from nf-e2e-test-data repository');

          // Now generate test data based on detected repository type
          const dataSpinner = ora('Generating test data...').start();
          try {
            // Determine collection name from repository detection:
            // - Core repo: use 'ninja-forms' collection
            // - Add-on repo: strip 'ninja-forms-' prefix to get collection folder name
            //   (e.g. ninja-forms-user-analytics → user-analytics)
            // - Fall back to 'ninja-forms' if no matching collection exists
            let collection = 'ninja-forms';

            if (repoInfo.type === 'addon' && repoInfo.slug) {
              const addonCollection = repoInfo.slug.replace(/^ninja-forms-/, '');
              // Check if a matching collection folder exists in the synced config
              const collectionDir = path.join(cwd, '.nf-e2e', 'plugins', 'nf-e2e-data-generator', 'src', 'Config', addonCollection);
              if (addonCollection && await fs.pathExists(collectionDir)) {
                collection = addonCollection;
              }
            }

            dataSpinner.text = `Generating test data for: ${collection}`;

            await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'nf-e2e', 'generate', collection], {
              cwd,
              reject: false,
              stdio: 'pipe'
            });

            dataSpinner.succeed(`Test data generated for: ${collection}`);
          } catch (error) {
            dataSpinner.info('Test data generation completed with some skipped collections');
          }
        } else {
          syncSpinner.warn('Could not sync config - check GITHUB_TOKEN for private repo access');
          console.log(chalk.dim('   Set GITHUB_TOKEN environment variable and retry'));
          console.log(chalk.dim('   Or manually clone: gh repo clone Saturday-Drive/nf-e2e-test-data'));
        }
      } catch (error) {
        syncSpinner.info('Config sync skipped - will need manual sync');
        console.log(chalk.dim('   Set GITHUB_TOKEN and run: yarn nf-e2e start --clean'));
      }
    }

    console.log(chalk.green('\n✅ WordPress environment is ready!\n'));
    console.log(chalk.bold('Access URLs:'));
    console.log(`  WordPress: ${chalk.cyan(`http://localhost:${developmentPort}`)}`);
    console.log(`  Admin: ${chalk.cyan(`http://localhost:${developmentPort}/wp-admin`)}`);
    console.log(`  Username: ${chalk.cyan('admin')}`);
    console.log(`  Password: ${chalk.cyan('password')}`);
    console.log('');
    console.log(chalk.bold('Next steps:'));
    console.log('  Run tests:');
    console.log(chalk.cyan('  $ npx nf-e2e test'));
    console.log('');

  } catch (error) {
    console.error(chalk.red('\n❌ Error:'), error.message);
    if (error.stack) {
      console.error(chalk.dim(error.stack));
    }
    process.exit(1);
  }
}

module.exports = start;

// Allow running directly
if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {};

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--php' && args[i + 1]) {
      options.php = args[++i];
    } else if (args[i] === '--wp' && args[i + 1]) {
      options.wp = args[++i];
    } else if (args[i] === '--theme' && args[i + 1]) {
      options.theme = args[++i];
    } else if (args[i] === '--plugin' && args[i + 1]) {
      options.plugin = args[++i];
    } else if (args[i] === '--no-frp') {
      options.frp = false;
    }
  }

  start(options).catch(console.error);
}
