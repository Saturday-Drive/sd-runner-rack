#!/usr/bin/env node

/**
 * Main CLI entry point for nf-e2e command
 */

const { program } = require('commander');
const chalk = require('chalk');
const packageJson = require('../package.json');

program
  .name('nf-e2e')
  .description('Ninja Forms E2E Testing Toolkit')
  .version(packageJson.version);

program
  .command('setup')
  .description('Set up E2E testing in the current project')
  .option('-d, --dir <directory>', 'Target directory', process.cwd())
  .option('--skip-wp-env', 'Skip wp-env installation (use external WordPress environment)')
  .option('--external-url <url>', 'WordPress site URL (required when --skip-wp-env is used)')
  .option('--wp-user <username>', 'WordPress admin username (used when --skip-wp-env is set)')
  .option('--wp-password <password>', 'WordPress admin password (used when --skip-wp-env is set)')
  .option('--wp-cli-prefix <prefix>', 'WP-CLI command prefix (e.g., "lando " or "ddev ")')
  .option('--plugins-path <path>', 'Absolute path to wp-content/plugins directory')
  .option('--php <version>', 'PHP version (e.g., 8.2, 8.1, 8.0, 7.4)')
  .option('--wp <version>', 'WordPress version (e.g., latest, 6.4, 6.3)')
  .option('--theme <name>', 'WordPress theme (e.g., twentytwentyfive)')
  .option('--frp', 'Include NF E2E Data Generator plugin (default: true)')
  .option('--no-frp', 'Skip NF E2E Data Generator plugin')
  .option('--install-data', 'Install plugin and generate test data (for external environments)')
  .option('--non-interactive', 'Run without prompts (use defaults or provided options)')
  .action(async (options) => {
    const setup = require('./setup');
    await setup(options);
  });

program
  .command('test')
  .description('Run E2E tests (CI mode by default)')
  .option('-a, --addon <name>', 'Test a specific addon')
  .option('-b, --browser <browser>', 'Browser to use (chrome, chromium, edge, electron, firefox). Default: electron (CI), chrome (interactive)')
  .option('--skip <addons>', 'Comma-separated list of addons to skip')
  .option('--add <addons>', 'Comma-separated list of addons to test')
  .option('--open', 'Open Cypress interactive UI (headed mode)')
  .option('--headed', 'Run in headed mode (alias for --open)')
  .option('--clean', 'Clean artifacts and reset database before running tests')
  .option('--reset-db', 'Reset database before running tests (faster than --clean)')
  .action(async (options) => {
    const test = require('./test');
    await test(options);
  });

program
  .command('start')
  .description('Start WordPress environment with specified configuration')
  .option('--php <version>', 'PHP version (e.g., 8.2, 8.1, 8.0, 7.4)')
  .option('--wp <version>', 'WordPress version (e.g., latest, 6.4, 6.3)')
  .option('--theme <name>', 'WordPress theme')
  .option('--plugin <path>', 'Path to local plugin to test')
  .option('--no-frp', 'Skip NF E2E Data Generator plugin installation')
  .option('--no-clean', 'Skip automatic cleanup (keep existing environment)')
  .action(async (options) => {
    const start = require('./start');
    await start(options);
  });

program
  .command('cleanup')
  .description('Clean up test environment')
  .option('--auto', 'Automatic cleanup (artifacts, results, cache)')
  .option('--repos', 'Clean up cloned repositories')
  .option('--env', 'Stop WordPress environment')
  .option('--destroy', 'Destroy WordPress environment (removes containers, volumes, and data)')
  .option('--reset-db', 'Reset database only (keep containers running)')
  .option('--artifacts', 'Remove Cypress artifacts (videos, screenshots)')
  .option('--results', 'Remove test results')
  .option('--cache', 'Remove downloaded plugins cache')
  .option('--cypress-cache', 'Remove Cypress binary cache (~/.cache/Cypress)')
  .option('--docker', 'Clean up orphaned Docker containers and volumes')
  .option('--all', 'Clean up everything (except destroy - use --destroy explicitly)')
  .action(async (options) => {
    const cleanup = require('./cleanup');
    await cleanup(options);
  });

program
  .command('init')
  .description('Initialize a new test suite for an addon')
  .argument('<addon-name>', 'Name of the addon')
  .action(async (addonName) => {
    const init = require('./init');
    await init(addonName);
  });

program
  .command('update')
  .description('Update nf-e2e-testing-toolkit to the latest version')
  .option('-d, --dir <directory>', 'Target directory', process.cwd())
  .action(async (options) => {
    const update = require('./update');
    await update(options);
  });

program.parse();
