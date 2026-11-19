#!/usr/bin/env node

/**
 * Setup command - Initialize E2E testing in a project
 */

const path = require('path');
const fs = require('fs-extra');
const chalk = require('chalk');
const ora = require('ora');
const inquirer = require('inquirer');
const { execSync } = require('child_process');
const { setupProject, detectRepositoryType } = require('../lib');

async function setup(options = {}) {
  const targetDir = options.dir || process.cwd();

  console.log(chalk.bold('\n🚀 Ninja Forms E2E Testing Setup\n'));

  // Detect repository type
  const repoInfo = await detectRepositoryType(targetDir);

  // Display repository detection result
  if (repoInfo.type === 'core') {
    console.log(chalk.bold('📦 Detected: ') + chalk.green('Ninja Forms Core Repository'));
    console.log(chalk.dim(`   Will configure current code as Ninja Forms plugin\n`));
  } else if (repoInfo.type === 'addon') {
    console.log(chalk.bold('📦 Detected: ') + chalk.cyan(`Ninja Forms Add-on: ${repoInfo.slug}`));
    console.log(chalk.dim(`   Will configure latest Ninja Forms core + current add-on code\n`));
  } else {
    console.log(chalk.bold('📦 Repository: ') + chalk.yellow('Unknown / External'));
    console.log(chalk.dim(`   Will configure latest Ninja Forms core only\n`));
  }

  // Determine if running in non-interactive mode (CI/GitHub Actions)
  const isNonInteractive = options.nonInteractive ||
                           process.env.CI === 'true' ||
                           !process.stdin.isTTY;

  let answers;

  if (isNonInteractive) {
    // Use CLI options or defaults in non-interactive mode
    console.log(chalk.dim('Running in non-interactive mode...'));
    answers = {
      skipWpEnv: options.skipWpEnv || false,
      externalUrl: options.externalUrl || '',
      wpUser: options.wpUser || 'admin',
      wpPassword: options.wpPassword || 'password',
      wpCliPrefix: options.wpCliPrefix || '',
      pluginsPath: options.pluginsPath || '/var/www/html/wp-content/plugins/',
      // Map 'current' to 'latest' for backwards compatibility with wp-env
      wpVersion: (options.wp === 'current' ? 'latest' : options.wp) || 'latest',
      phpVersion: options.php || '8.2',
      theme: options.theme || 'twentytwentyfive',
      includeFRP: options.frp !== false, // Default true unless --no-frp
      installData: options.installData || false, // For external environments: install plugin and generate data
    };
  } else {
    // Ask for configuration interactively
    const questions = [];

    // Ask if user wants to skip wp-env installation
    if (options.skipWpEnv === undefined) {
      questions.push({
        type: 'confirm',
        name: 'skipWpEnv',
        message: 'Skip wp-env installation? (Use external WordPress environment)',
        default: false,
      });
    }

    // Only prompt if there are questions to ask so far
    let initialAnswers = {};
    if (questions.length > 0) {
      initialAnswers = await inquirer.prompt(questions);
    }

    const skipWpEnv = options.skipWpEnv !== undefined ? options.skipWpEnv : initialAnswers.skipWpEnv;

    // Reset questions array for remaining questions
    const remainingQuestions = [];

    // If skipping wp-env, ask for external WordPress configuration
    if (skipWpEnv) {
      if (!options.externalUrl) {
        remainingQuestions.push({
          type: 'input',
          name: 'externalUrl',
          message: 'WordPress site URL:',
          default: 'http://localhost:8888',
          validate: (input) => {
            try {
              new URL(input);
              return true;
            } catch {
              return 'Please enter a valid URL (e.g., http://localhost:8888)';
            }
          }
        });
      }

      if (!options.wpUser) {
        remainingQuestions.push({
          type: 'input',
          name: 'wpUser',
          message: 'WordPress admin username:',
          default: 'admin',
        });
      }

      if (!options.wpPassword) {
        remainingQuestions.push({
          type: 'password',
          name: 'wpPassword',
          message: 'WordPress admin password:',
          mask: '*',
        });
      }

      if (!options.wpCliPrefix) {
        remainingQuestions.push({
          type: 'list',
          name: 'wpCliPrefix',
          message: 'Which local development environment are you using?',
          choices: [
            { name: 'Valet (macOS)', value: '' },
            { name: 'Lando', value: 'lando ' },
            { name: 'DDEV', value: 'ddev ' },
            { name: 'Local by Flywheel', value: '' },
            { name: 'MAMP/XAMPP (direct WP-CLI)', value: '' },
            { name: 'Other (custom prefix)', value: 'custom' },
          ],
          default: '',
        });
      }

      if (!options.pluginsPath) {
        remainingQuestions.push({
          type: 'input',
          name: 'pluginsPath',
          message: 'Absolute path to wp-content/plugins directory:',
          default: '/var/www/html/wp-content/plugins/',
        });
      }
    }

    // Only ask wp-env specific questions if NOT skipping wp-env
    if (!skipWpEnv) {
      if (!options.wp) {
        remainingQuestions.push({
          type: 'input',
          name: 'wpVersion',
          message: 'WordPress version:',
          default: 'latest',
        });
      }

      if (!options.php) {
        remainingQuestions.push({
          type: 'list',
          name: 'phpVersion',
          message: 'PHP version:',
          choices: ['8.3', '8.2', '8.1', '8.0', '7.4'],
          default: '8.2',
        });
      }

      if (!options.theme) {
        remainingQuestions.push({
          type: 'list',
          name: 'theme',
          message: 'WordPress theme:',
          choices: ['twentytwentyfive', 'twentytwentyfour', 'twentytwentythree', 'twentytwentytwo'],
          default: 'twentytwentyfive',
        });
      }

      if (options.frp === undefined) {
        remainingQuestions.push({
          type: 'confirm',
          name: 'includeFRP',
          message: 'Include NF E2E Data Generator plugin? (Provides test fixtures)',
          default: true,
        });
      }
    }

    // Prompt for remaining questions
    let finalAnswers = {};
    if (remainingQuestions.length > 0) {
      finalAnswers = await inquirer.prompt(remainingQuestions);
    }

    // Handle custom WP-CLI prefix
    let wpCliPrefix = options.wpCliPrefix || finalAnswers.wpCliPrefix || '';
    if (wpCliPrefix === 'custom') {
      const customPrefixAnswer = await inquirer.prompt([{
        type: 'input',
        name: 'customPrefix',
        message: 'Enter your custom WP-CLI prefix (e.g., "ssh user@server " or leave empty for direct wp):',
        default: '',
      }]);
      wpCliPrefix = customPrefixAnswer.customPrefix;
    }

    // Merge all answers
    answers = {
      skipWpEnv: skipWpEnv,
      externalUrl: options.externalUrl || finalAnswers.externalUrl || '',
      wpUser: options.wpUser || finalAnswers.wpUser || 'admin',
      wpPassword: options.wpPassword || finalAnswers.wpPassword || 'password',
      wpCliPrefix: wpCliPrefix,
      pluginsPath: options.pluginsPath || finalAnswers.pluginsPath || '/var/www/html/wp-content/plugins/',
      // Map 'current' to 'latest' for backwards compatibility with wp-env
      wpVersion: (options.wp === 'current' ? 'latest' : options.wp) || finalAnswers.wpVersion || 'latest',
      phpVersion: options.php || finalAnswers.phpVersion || '8.2',
      theme: options.theme || finalAnswers.theme || 'twentytwentyfive',
      includeFRP: options.frp !== false && (finalAnswers.includeFRP !== false),
      installData: false, // Will be asked later for external environments
    };
  }

  const spinner = ora('Setting up project files...').start();

  try {
    // Create config files
    // Note: Cypress support files are always overwritten to get latest utilities
    // Main config files (cypress.config.js, .wp-env.json) are only created if they don't exist
    const results = await setupProject(targetDir, {
      overwrite: false,        // Don't overwrite main config files
      overwriteSupport: true   // Always update Cypress support utilities
    });

    // Build plugins array based on repository type (only if not skipping wp-env)
    const plugins = [];

    if (!answers.skipWpEnv) {
      if (repoInfo.type === 'core') {
        // Ninja Forms core: use current directory as the plugin
        console.log(chalk.dim('   → Configuring current directory as Ninja Forms plugin'));
        plugins.push('.');
      } else if (repoInfo.type === 'addon') {
        // Addon: install latest Ninja Forms core + current addon
        console.log(chalk.dim('   → Configuring latest Ninja Forms core from WordPress.org'));
        plugins.push('https://downloads.wordpress.org/plugin/ninja-forms.zip');
        console.log(chalk.dim(`   → Configuring current directory as ${repoInfo.slug} add-on`));
        plugins.push('.');
      } else {
        // Unknown: just install latest Ninja Forms
        console.log(chalk.dim('   → Configuring latest Ninja Forms core from WordPress.org'));
        plugins.push('https://downloads.wordpress.org/plugin/ninja-forms.zip');
      }

      // Add E2E Data Generator plugin if requested
      if (answers.includeFRP) {
        console.log(chalk.dim('   → Adding NF E2E Data Generator plugin'));

        // Create local plugin directory
        const e2ePluginDir = path.join(targetDir, '.nf-e2e', 'plugins', 'nf-e2e-data-generator');
        await fs.ensureDir(e2ePluginDir);

        // Copy the plugin file from toolkit templates
        const toolkitPath = path.dirname(__dirname);
        const sourcePlugin = path.join(toolkitPath, 'templates', 'nf-e2e-data-generator.php');
        const destPlugin = path.join(e2ePluginDir, 'nf-e2e-data-generator.php');

        if (await fs.pathExists(sourcePlugin)) {
          await fs.copy(sourcePlugin, destPlugin);
          console.log(chalk.dim('   → Installed NF E2E Data Generator from toolkit'));
        } else {
          console.log(chalk.yellow('   → Warning: NF E2E Data Generator template not found'));
        }

        // Reference local plugin directory in wp-env config
        plugins.push('./.nf-e2e/plugins/nf-e2e-data-generator');
      }

      // Update .wp-env.json with user preferences
      const wpEnvPath = path.join(targetDir, '.wp-env.json');
      const wpEnvConfig = {
        phpVersion: answers.phpVersion,
        // wp-env expects null for latest WordPress version, not "latest"
        core: answers.wpVersion === 'latest' ? null : answers.wpVersion,
        plugins: plugins,
        // Set the default theme - wp-env expects "WordPress/theme-slug" format
        themes: [`WordPress/${answers.theme}`],
        config: {
          WP_DEBUG: true,
          WP_DEBUG_LOG: true,
          WP_DEBUG_DISPLAY: false,
          SCRIPT_DEBUG: true
        }
      };

      await fs.writeJson(wpEnvPath, wpEnvConfig, { spaces: 2 });
      console.log(chalk.dim('   → Created .wp-env.json configuration'));
    } else {
      console.log(chalk.yellow('   → Skipping .wp-env.json (using external WordPress environment)'));
    }

    // Update cypress.config.js with repository information
    const cypressConfigPath = path.join(targetDir, 'cypress.config.js');
    if (await fs.pathExists(cypressConfigPath)) {
      console.log(chalk.dim('   → Updating Cypress configuration with repository data'));

      let cypressConfigContent = await fs.readFile(cypressConfigPath, 'utf8');

      // Extract repository owner and name from URL
      let repoOwner = 'Saturday-Drive';
      let repoName = '';

      if (repoInfo.type === 'core' || repoInfo.type === 'addon') {
        const packageJsonPath = path.join(targetDir, 'package.json');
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

      // Determine base URL (external URL or default localhost)
      const baseUrl = answers.externalUrl || 'http://localhost:8888';

      // Update base URL in cypress config
      cypressConfigContent = cypressConfigContent.replace(
        /baseUrl: 'http:\/\/localhost:\d+'/,
        `baseUrl: '${baseUrl}'`
      );

      // Update wp_site URL in env config
      cypressConfigContent = cypressConfigContent.replace(
        /url: 'http:\/\/localhost:\d+'/,
        `url: '${baseUrl}'`
      );

      // Update wp_site user and password (only if skipWpEnv is true)
      if (answers.skipWpEnv) {
        cypressConfigContent = cypressConfigContent.replace(
          /user: '[^']*'/,
          `user: '${answers.wpUser}'`
        );

        cypressConfigContent = cypressConfigContent.replace(
          /pass: '[^']*'/,
          `pass: '${answers.wpPassword}'`
        );

        // Update WP-CLI prefix
        cypressConfigContent = cypressConfigContent.replace(
          /precli: '[^']*'/,
          `precli: '${answers.wpCliPrefix}'`
        );

        // Update plugins directory path
        cypressConfigContent = cypressConfigContent.replace(
          /absolutePath: '[^']*'/,
          `absolutePath: '${answers.pluginsPath}'`
        );
      }

      // Replace the empty values with detected data
      cypressConfigContent = cypressConfigContent.replace(
        /pluginSlug: '',/,
        `pluginSlug: '${repoInfo.slug || ''}',`
      );

      cypressConfigContent = cypressConfigContent.replace(
        /currentRepo: '',/,
        `currentRepo: '${repoOwner}/${repoName}',`
      );

      cypressConfigContent = cypressConfigContent.replace(
        /GITHUB_TOKEN: '',/,
        `GITHUB_TOKEN: '${githubToken}',`
      );

      await fs.writeFile(cypressConfigPath, cypressConfigContent, 'utf8');

      if (answers.externalUrl) {
        console.log(chalk.dim(`   → Configured Cypress base URL: ${baseUrl}`));
      }
    }

    // Log what was set up
    spinner.text = 'Finalizing setup...';
    if (results['cypress-support']?.overwritten) {
      console.log(chalk.dim('   → Cypress support files updated to latest version'));
    }

    // Create cypress directory structure
    const cypressDir = path.join(targetDir, 'cypress');
    await fs.ensureDir(path.join(cypressDir, 'e2e'));
    await fs.ensureDir(path.join(cypressDir, 'fixtures'));
    await fs.ensureDir(path.join(cypressDir, 'support'));
    await fs.ensureDir(path.join(cypressDir, 'screenshots'));
    await fs.ensureDir(path.join(cypressDir, 'videos'));

    // Check if there are any existing tests in e2e or integration folders
    const e2eDir = path.join(cypressDir, 'e2e');
    const integrationDir = path.join(cypressDir, 'integration');

    spinner.succeed('Project setup complete!');

    // For external environments, offer to install and configure test data
    if (answers.skipWpEnv && !isNonInteractive) {
      console.log('');
      const installDataAnswer = await inquirer.prompt([{
        type: 'confirm',
        name: 'installData',
        message: 'Would you like to install the NF E2E Data Generator plugin and generate test data now?',
        default: true,
      }]);
      answers.installData = installDataAnswer.installData;
    }

    // Install test data for external environments if requested
    if (answers.skipWpEnv && answers.installData) {
      console.log('');
      const installSpinner = ora('Installing NF E2E Data Generator...').start();

      try {
        // Step 1: Copy plugin to external plugins directory
        const toolkitPath = path.dirname(__dirname);
        const sourcePlugin = path.join(toolkitPath, 'templates', 'nf-e2e-data-generator.php');
        const destPluginDir = path.join(answers.pluginsPath, 'nf-e2e-data-generator');
        const destPlugin = path.join(destPluginDir, 'nf-e2e-data-generator.php');

        await fs.ensureDir(destPluginDir);
        await fs.copy(sourcePlugin, destPlugin);
        installSpinner.text = 'Plugin files copied...';

        // Build WP-CLI command prefix
        const wpCmd = answers.wpCliPrefix ? `${answers.wpCliPrefix}wp` : 'wp';

        // Step 2: Activate the plugin
        installSpinner.text = 'Activating plugin...';
        try {
          execSync(`${wpCmd} plugin activate nf-e2e-data-generator`, {
            stdio: 'pipe',
            encoding: 'utf8'
          });
        } catch (activateError) {
          // Plugin might already be active, continue
          console.log(chalk.dim('\n   Plugin may already be active, continuing...'));
        }

        // Step 3: Sync test data configuration
        installSpinner.text = 'Syncing test data from repository...';
        const githubToken = process.env.GITHUB_TOKEN || '';
        const tokenArg = githubToken ? ` --token=${githubToken}` : '';

        try {
          execSync(`${wpCmd} nf-e2e sync_config --force${tokenArg}`, {
            stdio: 'pipe',
            encoding: 'utf8',
            env: { ...process.env, GITHUB_TOKEN: githubToken }
          });
        } catch (syncError) {
          installSpinner.warn('Could not sync test data (GITHUB_TOKEN may be required)');
          console.log(chalk.yellow('   You can manually sync later with:'));
          console.log(chalk.cyan(`   $ ${wpCmd} nf-e2e sync_config --force`));
        }

        // Step 4: Generate test fixtures
        installSpinner.text = 'Generating test fixtures...';
        try {
          execSync(`${wpCmd} nf-e2e generate ninja-forms`, {
            stdio: 'pipe',
            encoding: 'utf8'
          });
          installSpinner.succeed('Test data installed and generated!');
        } catch (generateError) {
          installSpinner.warn('Could not generate test data');
          console.log(chalk.yellow('   You can manually generate later with:'));
          console.log(chalk.cyan(`   $ ${wpCmd} nf-e2e generate ninja-forms`));
        }

      } catch (installError) {
        installSpinner.fail('Could not install test data');
        console.log(chalk.yellow('   Error: ' + installError.message));
        console.log(chalk.dim('   You can manually install later - see instructions below.'));
      }
    }

    console.log(chalk.green('\n✅ Setup complete!\n'));
    console.log(chalk.bold('Configuration:'));
    console.log(`  Repository Type: ${chalk.cyan(repoInfo.type === 'core' ? 'Ninja Forms Core' : repoInfo.type === 'addon' ? `Add-on (${repoInfo.slug})` : 'Unknown')}`);

    if (answers.skipWpEnv) {
      console.log(`  Environment: ${chalk.yellow('External WordPress')}`);
      console.log(`  WordPress URL: ${chalk.cyan(answers.externalUrl)}`);
    } else {
      console.log(`  Environment: ${chalk.cyan('wp-env (local)')}`);
      console.log(`  WordPress: ${chalk.cyan(answers.wpVersion)}`);
      console.log(`  PHP: ${chalk.cyan(answers.phpVersion)}`);
      console.log(`  Theme: ${chalk.cyan(answers.theme)}`);
      console.log(`  Plugins: ${chalk.cyan(plugins.length)} configured`);
      if (repoInfo.type === 'core') {
        console.log(chalk.dim(`    - Current directory (as Ninja Forms)`));
      } else if (repoInfo.type === 'addon') {
        console.log(chalk.dim(`    - Latest Ninja Forms core`));
        console.log(chalk.dim(`    - Current directory (as ${repoInfo.slug})`));
      } else {
        console.log(chalk.dim(`    - Latest Ninja Forms core`));
      }
      if (answers.includeFRP) {
        console.log(chalk.dim(`    - NF E2E Data Generator`));
      }
    }

    console.log('');
    console.log(chalk.bold('Next steps:'));

    if (answers.skipWpEnv) {
      if (answers.installData) {
        // Test data was installed, simplified next steps
        console.log('  1. Ensure your WordPress environment is running at:');
        console.log(chalk.cyan(`     ${answers.externalUrl}`));
        console.log('  2. Run tests:');
        console.log(chalk.cyan('     $ yarn nf-e2e test'));
      } else {
        // Test data was NOT installed, show manual steps
        const wpCmd = answers.wpCliPrefix ? `${answers.wpCliPrefix}wp` : 'wp';
        console.log('  1. Ensure your WordPress environment is running at:');
        console.log(chalk.cyan(`     ${answers.externalUrl}`));
        console.log('  2. Install the NF E2E Data Generator plugin:');
        console.log(chalk.dim(`     Copy from: node_modules/@ninja-forms/e2e-testing-toolkit/templates/nf-e2e-data-generator.php`));
        console.log(chalk.dim(`     To: ${answers.pluginsPath}nf-e2e-data-generator/nf-e2e-data-generator.php`));
        console.log('  3. Activate and sync test data:');
        console.log(chalk.cyan(`     $ ${wpCmd} plugin activate nf-e2e-data-generator`));
        console.log(chalk.cyan(`     $ ${wpCmd} nf-e2e sync_config --force`));
        console.log('  4. Generate test fixtures:');
        console.log(chalk.cyan(`     $ ${wpCmd} nf-e2e generate ninja-forms`));
        console.log('  5. Run tests:');
        console.log(chalk.cyan('     $ yarn nf-e2e test'));
      }
    } else {
      console.log('  1. Start WordPress environment:');
      console.log(chalk.cyan('     $ yarn nf-e2e start'));
      console.log('  2. Run tests:');
      console.log(chalk.cyan('     $ yarn nf-e2e test'));
    }

    // Test data generation reminder
    console.log('');
    console.log(chalk.bold('📦 Test Data Information:'));
    if (!answers.skipWpEnv) {
      console.log(chalk.dim('   When using wp-env, test data is automatically generated during:'));
      console.log(chalk.cyan('     $ yarn nf-e2e start'));
      console.log(chalk.dim('   The start command syncs fixtures from nf-e2e-test-data repository'));
      console.log(chalk.dim('   and generates forms, submissions, and test pages.'));
    } else {
      if (answers.installData) {
        console.log(chalk.dim('   Test data has been installed and generated.'));
        console.log(chalk.dim('   To regenerate or add more collections, use WP-CLI commands:'));
      } else {
        console.log(chalk.dim('   For manual environments, use WP-CLI commands to manage test data:'));
      }
      const wpCmd = answers.wpCliPrefix ? `${answers.wpCliPrefix}wp` : 'wp';
      console.log(chalk.cyan(`     $ ${wpCmd} nf-e2e generate ninja-forms`));
      console.log(chalk.cyan(`     $ ${wpCmd} nf-e2e generate stripe`));
      console.log(chalk.dim('   Or use Cypress commands in your tests:'));
      console.log(chalk.cyan(`     cy.generateTestData('ninja-forms')`));
    }

  } catch (error) {
    spinner.fail('Setup failed');
    console.error(chalk.red('\n❌ Error:'), error.message);
    process.exit(1);
  }
}

module.exports = setup;

// Allow running directly
if (require.main === module) {
  setup().catch(console.error);
}
