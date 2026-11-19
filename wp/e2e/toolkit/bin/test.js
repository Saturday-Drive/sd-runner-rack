#!/usr/bin/env node

/**
 * Test command - Run E2E tests
 *
 * Supports both wp-env and external WordPress environments (Valet, Lando, Local WP, etc.)
 */

const path = require('path');
const chalk = require('chalk');
const ora = require('ora');
const execa = require('execa');
const fs = require('fs-extra');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

/**
 * Custom fetch implementation that handles both HTTP and HTTPS
 * with support for self-signed certificates (common in local dev)
 */
async function customFetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const isHttps = parsedUrl.protocol === 'https:';
    const lib = isHttps ? https : http;

    const requestOptions = {
      method: options.method || 'GET',
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      timeout: options.timeout || 5000,
      // Allow self-signed certificates for local development
      rejectUnauthorized: false
    };

    const req = lib.request(requestOptions, (res) => {
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        statusText: res.statusMessage
      });
      res.on('data', () => {}); // consume response
    });

    req.on('error', (err) => {
      reject(err);
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });

    if (options.signal) {
      options.signal.addEventListener('abort', () => {
        req.destroy();
        reject(new Error('Request aborted'));
      });
    }

    req.end();
  });
}

// Use native fetch if available, otherwise use custom implementation
let fetch;
try {
  fetch = globalThis.fetch;
  if (!fetch) {
    throw new Error('Native fetch not available');
  }
} catch (e) {
  fetch = customFetch;
}

/**
 * Detect if using an external WordPress environment (not wp-env)
 * @param {string} cypressConfigContent - Content of cypress.config.js
 * @returns {Object} { isExternal: boolean, precli: string, envType: string }
 */
function detectEnvironmentType(cypressConfigContent) {
  // Extract precli setting
  const precliMatch = cypressConfigContent.match(/precli:\s*['"]([^'"]*)['"]/);
  const precli = precliMatch ? precliMatch[1] : 'wp-env run cli ';

  // Determine environment type based on precli
  const isWpEnv = precli.includes('wp-env');
  const isLando = precli.includes('lando');
  const isValet = precli.includes('valet');
  const isDdev = precli.includes('ddev');
  const isLocalWp = precli.includes('local-') || precli.includes('/Local/');

  let envType = 'wp-env';
  if (isLando) envType = 'lando';
  else if (isValet) envType = 'valet';
  else if (isDdev) envType = 'ddev';
  else if (isLocalWp) envType = 'local-wp';
  else if (!isWpEnv) envType = 'external';

  return {
    isExternal: !isWpEnv,
    precli,
    envType
  };
}

async function test(options = {}) {
  // Determine if running in interactive mode
  const isInteractive = options.open || options.headed;
  const mode = isInteractive ? 'Interactive' : 'CI';

  // Validate browser option
  const supportedBrowsers = ['chrome', 'chromium', 'edge', 'electron', 'firefox'];
  const requestedBrowser = options.browser?.toLowerCase();

  // Default: electron for CI (best headless support), chrome for interactive
  const defaultBrowser = isInteractive ? 'chrome' : 'electron';
  const browser = requestedBrowser || defaultBrowser;

  if (requestedBrowser && !supportedBrowsers.includes(requestedBrowser)) {
    console.error(chalk.red(`\n❌ Unsupported browser: ${options.browser}`));
    console.log(chalk.yellow('\nSupported browsers:'));
    supportedBrowsers.forEach(b => console.log(chalk.cyan(`  - ${b}`)));
    console.log('');
    process.exit(1);
  }

  console.log(chalk.bold(`\n🧪 Running Ninja Forms E2E Tests (${mode} Mode)\n`));
  console.log(chalk.dim(`   Browser: ${browser}\n`));

  // Determine the correct project directory
  let cwd = process.cwd();
  
  // If running from the toolkit directory, try to find the actual project directory
  if (cwd.includes('nf-e2e-testing-toolkit')) {
    // Look for package.json to identify the project root
    const potentialDirs = [
      process.env.WORKSPACE,  // Set by the toolkit
      process.env.PWD,        // Original directory
      '/home/apps/vslan/web/wp-content/plugins/ninja-forms' // Fallback
    ].filter(Boolean);
    
    for (const dir of potentialDirs) {
      const packagePath = path.join(dir, 'package.json');
      const cypressPath = path.join(dir, 'cypress.config.js');
      if (await fs.pathExists(packagePath) && await fs.pathExists(cypressPath)) {
        cwd = dir;
        break;
      }
    }
  }

  // Pre-test cleanup if requested
  if (options.clean || options.resetDb) {
    console.log(chalk.cyan('Pre-test cleanup enabled\n'));
    const cleanup = require('./cleanup');
    await cleanup({
      auto: true,
      resetDb: options.resetDb || options.clean,
      artifacts: options.clean,
      results: options.clean
    });
    console.log('');
  }

  // Read baseUrl and environment type from Cypress config
  let baseUrl = 'http://localhost:8888'; // Default fallback
  let envInfo = { isExternal: false, precli: 'wp-env run cli ', envType: 'wp-env' };
  const cypressConfigPath = path.join(cwd, 'cypress.config.js');

  // Debug: Show paths being used
  console.log(chalk.dim(`   Working directory: ${cwd}`));
  console.log(chalk.dim(`   Looking for config: ${cypressConfigPath}`));

  let cypressConfigContent = '';
  try {
    if (await fs.pathExists(cypressConfigPath)) {
      console.log(chalk.green('   ✓ Found Cypress config'));
      cypressConfigContent = await fs.readFile(cypressConfigPath, 'utf8');

      // Detect environment type (wp-env vs external)
      envInfo = detectEnvironmentType(cypressConfigContent);
      if (envInfo.isExternal) {
        console.log(chalk.cyan(`   Environment: ${envInfo.envType} (external)`));
      } else {
        console.log(chalk.dim(`   Environment: wp-env`));
      }

      // Extract baseUrl from e2e config using regex
      const baseUrlMatch = cypressConfigContent.match(/baseUrl:\s*['"]([^'"]+)['"]/);
      if (baseUrlMatch && baseUrlMatch[1]) {
        baseUrl = baseUrlMatch[1];
        console.log(chalk.dim(`   Found baseUrl in config: ${baseUrl}`));
      }

      // Also try to extract from env.wp_site.url if baseUrl is not found
      if (!baseUrlMatch) {
        const wpSiteUrlMatch = cypressConfigContent.match(/url:\s*['"]([^'"]+)['"]/);
        if (wpSiteUrlMatch && wpSiteUrlMatch[1]) {
          baseUrl = wpSiteUrlMatch[1];
          console.log(chalk.dim(`   Found wp_site.url in config: ${baseUrl}`));
        }
      }
    } else {
      console.log(chalk.yellow('   ⚠ Cypress config not found, using default URL'));
    }
  } catch (error) {
    // If we can't read the config, use default
    console.log(chalk.dim(`   Could not read Cypress config, using default URL: ${baseUrl}`));
  }

  // Set environment variables
  const env = {
    ...process.env,
    BROWSER: browser,
    SPECIFIC_ADDON: options.addon || '',
    SKIP_ADDONS: options.skip || '',
    ADD_ADDONS: options.add || '',
    WORKSPACE: cwd,
  };

  const spinner = ora('Checking WordPress environment...').start();

  try {
    // Check if WordPress is accessible via HTTP
    let isRunning = false;
    let actualRunningPort = null;

    // First, try the configured baseUrl
    try {
      console.log(chalk.dim(`   Testing connection to: ${baseUrl}`));

      // Use custom fetch with longer timeout for external environments
      const timeout = envInfo.isExternal ? 10000 : 5000;
      const response = await customFetch(baseUrl, {
        method: 'HEAD',
        timeout
      });

      console.log(chalk.dim(`   Response status: ${response.status}`));

      // Check for successful response or redirect (WordPress often redirects)
      isRunning = response.ok || response.status === 301 || response.status === 302 || response.status === 200;

      if (isRunning) {
        console.log(chalk.green(`   ✓ WordPress responding on ${baseUrl}`));
      } else {
        console.log(chalk.yellow(`   ⚠ Unexpected status ${response.status} from ${baseUrl}`));
      }

    } catch (error) {
      // Not running or not accessible
      console.log(chalk.red(`   ✗ Connection failed: ${error.message}`));
      isRunning = false;
    }

    // For EXTERNAL environments (Valet, Lando, etc.): Skip Docker detection
    // Only do additional detection for wp-env environments
    if (!isRunning && !envInfo.isExternal) {
      spinner.text = 'Trying wp-env detection...';

      try {
        // Calculate project hash (same as in start.js)
        const projectHash = crypto.createHash('md5').update(cwd).digest('hex');

        // Check for running containers for this project
        const { stdout } = await execa('docker', [
          'ps',
          '--format', '{{.Names}}\t{{.Ports}}',
          '--filter', `name=${projectHash}`
        ], {
          stdio: 'pipe',
          reject: false
        });

        if (stdout.trim()) {
          // Extract port from running containers
          const portMatch = stdout.match(/0\.0\.0\.0:(\d+)->80/);
          if (portMatch) {
            actualRunningPort = parseInt(portMatch[1]);
            // Test if WordPress is accessible on the detected port
            try {
              const response = await customFetch(`http://localhost:${actualRunningPort}`, {
                method: 'HEAD',
                timeout: 3000
              });

              if (response.ok || response.status === 301 || response.status === 302 || response.status === 200) {
                isRunning = true;
                baseUrl = `http://localhost:${actualRunningPort}`;
                spinner.text = `WordPress detected on port ${actualRunningPort}`;
              }
            } catch (e) {
              // Port detected but WordPress not responding
            }
          }
        }

        // Also check common wp-env ports
        if (!isRunning) {
          const commonPorts = [8888, 8889, 8890, 8962, 8963];
          for (const port of commonPorts) {
            try {
              const response = await customFetch(`http://localhost:${port}`, {
                method: 'HEAD',
                timeout: 1000
              });

              if (response.ok || response.status === 301 || response.status === 302 || response.status === 200) {
                isRunning = true;
                actualRunningPort = port;
                baseUrl = `http://localhost:${port}`;
                spinner.text = `WordPress found on port ${port}`;
                break;
              }
            } catch (e) {
              // Not on this port, continue
            }
          }
        }
      } catch (error) {
        // Docker not available or other error
      }
    }

    // Handle "not running" state with environment-specific messages
    if (!isRunning) {
      spinner.warn('WordPress environment not accessible');

      if (envInfo.isExternal) {
        // External environment (Valet, Lando, etc.)
        console.log(chalk.yellow(`\n⚠️  Cannot connect to ${envInfo.envType} WordPress environment`));
        console.log(chalk.dim(`   Configured URL: ${baseUrl}`));
        console.log('');
        console.log(chalk.bold('Troubleshooting:'));

        if (envInfo.envType === 'valet') {
          console.log(chalk.dim('   1. Ensure Valet is running: valet start'));
          console.log(chalk.dim('   2. Check the site is linked: valet links'));
          console.log(chalk.dim('   3. Verify the URL in cypress.config.js matches your Valet site'));
        } else if (envInfo.envType === 'lando') {
          console.log(chalk.dim('   1. Ensure Lando is running: lando start'));
          console.log(chalk.dim('   2. Check site info: lando info'));
          console.log(chalk.dim('   3. Verify the URL in cypress.config.js matches your Lando site'));
        } else if (envInfo.envType === 'ddev') {
          console.log(chalk.dim('   1. Ensure DDEV is running: ddev start'));
          console.log(chalk.dim('   2. Check site URL: ddev describe'));
          console.log(chalk.dim('   3. Verify the URL in cypress.config.js'));
        } else {
          console.log(chalk.dim('   1. Ensure your WordPress environment is running'));
          console.log(chalk.dim('   2. Verify the baseUrl in cypress.config.js is correct'));
          console.log(chalk.dim(`   3. Test manually: curl ${baseUrl}`));
        }

        console.log('');
        console.log(chalk.dim('   If using HTTPS with self-signed certificates, the toolkit should handle this.'));
        console.log(chalk.dim('   If issues persist, check your local SSL configuration.\n'));
      } else {
        // wp-env environment
        console.log(chalk.yellow('\n⚠️  WordPress environment is not running'));
        console.log(chalk.dim('   Please start it first with:'));
        console.log(chalk.cyan('   $ yarn nf-e2e start\n'));

        // Check if there's a port mismatch issue
        const expectedPort = baseUrl.match(/:(\d+)/)?.[1];
        if (expectedPort) {
          console.log(chalk.dim(`   Expected port: ${expectedPort}`));
          console.log(chalk.dim('   If you recently ran setup, the port configuration may have changed.'));
          console.log(chalk.dim('   Try running: yarn nf-e2e start --clean'));
        }
      }

      process.exit(1);
    } else if (!envInfo.isExternal && actualRunningPort && actualRunningPort !== parseInt(baseUrl.match(/:(\d+)/)?.[1])) {
      // wp-env: WordPress is running but on a different port than configured
      console.log(chalk.yellow(`\n⚠️  Port mismatch detected:`));
      console.log(chalk.dim(`   Cypress configured for: ${baseUrl}`));
      console.log(chalk.dim(`   WordPress running on: http://localhost:${actualRunningPort}`));
      console.log(chalk.green(`   Using detected port: ${actualRunningPort}`));
      baseUrl = `http://localhost:${actualRunningPort}`;
    }

    spinner.succeed('WordPress environment ready');

    // Build Cypress command based on mode
    const cypressCommand = isInteractive ? 'open' : 'run';
    const cypressArgs = [cypressCommand, '--browser', browser];

    // Add spec filter if testing a specific addon
    if (options.addon) {
      console.log(chalk.cyan(`\nTesting addon: ${options.addon}\n`));
      cypressArgs.push('--spec', `cypress/e2e/${options.addon}/**/*.{test,spec}.js`);
    }

    // Add config overrides for CI mode
    if (!isInteractive) {
      console.log(chalk.cyan('\nRunning tests in CI mode (headless)...\n'));
      console.log(chalk.dim('   Tip: Use --open flag to run in interactive mode\n'));
      cypressArgs.push('--headless', '--config', 'video=false,screenshotOnRunFailure=true');
    } else {
      console.log(chalk.cyan('\nOpening Cypress interactive UI...\n'));
      console.log(chalk.dim('   Tip: Close the Cypress window when done to exit\n'));
    }

    // Run Cypress with all options
    await execa('npx', ['cypress', ...cypressArgs], {
      cwd,
      env: {
        ...env,
        CYPRESS_BASE_URL: baseUrl,
        CYPRESS_CACHE_FOLDER: process.env.CYPRESS_CACHE_FOLDER || `${process.env.HOME}/.cache/Cypress`,
      },
      stdio: 'inherit',
    });

    console.log(chalk.green('\n✅ Tests completed!\n'));

  } catch (error) {
    spinner.fail('Test execution failed');

    // Determine if this is a Cypress test failure or environment issue
    const isCypressFailure = error.command?.includes('cypress') || error.failed;

    if (isCypressFailure) {
      // Cypress test failures - just show brief error, Cypress already reported details
      console.error(chalk.red('\n❌ Tests failed'));
      console.log(chalk.dim('   Check the output above for details\n'));
    } else {
      // Environment/setup errors - show full debug info
      console.error(chalk.red('\n❌ Error:'), error.message);

      console.log(chalk.yellow('\nDebug information:'));
      console.log(`  Browser: ${browser}`);
      console.log(`  Working directory: ${cwd}`);
      console.log(`  WordPress URL: ${baseUrl}`);
      console.log('');
      console.log(chalk.yellow('Troubleshooting:'));
      console.log('  1. Ensure wp-env is running: npx @wordpress/env start');
      console.log(`  2. Check WordPress is accessible: curl ${baseUrl}`);
      console.log('  3. View logs: npx @wordpress/env logs');
      console.log('');
    }

    // Preserve original exit code (Cypress uses specific exit codes)
    const exitCode = error.exitCode || error.code || 1;
    process.exit(exitCode);
  }
}

module.exports = test;

// Allow running directly
if (require.main === module) {
  const options = {
    addon: process.argv[2],
    browser: process.env.BROWSER, // Will use default logic in test()
  };
  test(options).catch(console.error);
}
