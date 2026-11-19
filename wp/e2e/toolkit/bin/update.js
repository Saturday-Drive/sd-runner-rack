#!/usr/bin/env node

/**
 * Update nf-e2e-testing-toolkit to the latest version
 */

const chalk = require('chalk');
const ora = require('ora');
const execa = require('execa');
const path = require('path');
const { detectPackageManager, getInstallationSource, getToolkitVersion } = require('../lib');

/**
 * Detect Yarn version (1.x or 2.x+)
 */
async function detectYarnVersion() {
  try {
    const result = await execa('yarn', ['--version'], { stdio: 'pipe' });
    const version = result.stdout.trim();
    const majorVersion = parseInt(version.split('.')[0], 10);
    return majorVersion;
  } catch (error) {
    return 1; // Default to v1 if detection fails
  }
}

/**
 * Update the toolkit
 */
async function update(options = {}) {
  const cwd = options.dir || process.cwd();

  console.log(chalk.cyan.bold('\n🔄 Updating nf-e2e-testing-toolkit\n'));

  try {
    // Detect package manager
    const spinner = ora('Detecting package manager...').start();
    const packageManager = await detectPackageManager(cwd);
    spinner.succeed(`Package manager: ${chalk.green(packageManager)}`);

    // Detect Yarn version if using Yarn
    let yarnVersion = 1;
    if (packageManager === 'yarn') {
      spinner.start('Detecting Yarn version...');
      yarnVersion = await detectYarnVersion();
      spinner.succeed(`Yarn version: ${chalk.green(yarnVersion + '.x')}`);
    }

    // Get installation source
    spinner.start('Checking current installation...');
    const source = await getInstallationSource(cwd);
    spinner.succeed(`Installation source: ${chalk.green(source.type)}`);

    // Get current version before update
    const currentVersion = await getToolkitVersion(cwd);
    if (currentVersion) {
      console.log(chalk.dim(`   Current version: ${currentVersion}`));
    }

    // Build update command
    let updateCommand;
    let updateArgs;

    if (source.type === 'local') {
      console.log(chalk.yellow('\n⚠️  Local installation detected'));
      console.log(chalk.dim(`   Path: ${source.spec}`));
      console.log(chalk.dim('   Local installations are not updated automatically.'));
      console.log(chalk.dim('   Pull the latest changes from the repository manually.\n'));
      return;
    }

    // Prepare update command based on package manager
    if (packageManager === 'yarn') {
      updateCommand = 'yarn';

      // Yarn v1 uses 'upgrade', v2+ uses different approach for GitHub
      if (source.type === 'github') {
        if (yarnVersion >= 2) {
          // Yarn v2+ with GitHub sources: format is 'package@github:org/repo'
          // Not just 'github:org/repo'
          updateArgs = ['add', `${source.name}@${source.spec}`, '-D'];
        } else {
          // Yarn v1 with GitHub sources
          updateArgs = ['upgrade', source.name, '--latest'];
        }
      } else {
        // npm registry sources
        const upgradeCmd = yarnVersion >= 2 ? 'up' : 'upgrade';
        updateArgs = [upgradeCmd, source.name, '--latest'];
      }
    } else if (packageManager === 'npm') {
      updateCommand = 'npm';
      if (source.type === 'github') {
        updateArgs = ['install', `${source.spec}`, '--save-dev'];
      } else {
        updateArgs = ['update', source.name];
      }
    } else if (packageManager === 'pnpm') {
      updateCommand = 'pnpm';
      if (source.type === 'github') {
        updateArgs = ['update', source.name, '--latest'];
      } else {
        updateArgs = ['update', source.name, '--latest'];
      }
    }

    // Check if GITHUB_TOKEN is needed
    const env = { ...process.env };
    if (source.type === 'github') {
      if (!process.env.GITHUB_TOKEN) {
        console.log(chalk.yellow('\n⚠️  GitHub Token Required'));
        console.log(chalk.dim('   For private repository access, set GITHUB_TOKEN:'));
        console.log(chalk.dim('   export GITHUB_TOKEN=your_token_here'));
        console.log(chalk.dim('   Find token in 1Password: nf-e2e-toolkit-access'));

        if (packageManager === 'yarn' && yarnVersion >= 2) {
          console.log(chalk.yellow('\n⚠️  Yarn v2+ GitHub Authentication'));
          console.log(chalk.dim('   Configure git credentials helper:'));
          console.log(chalk.cyan('   git config --global credential.helper store'));
          console.log(chalk.dim('   Then authenticate once with:'));
          console.log(chalk.cyan('   git clone https://github.com/Saturday-Drive/nf-e2e-testing-toolkit.git'));
          console.log(chalk.dim('   Enter username and GITHUB_TOKEN as password'));
        }
        console.log('');

        // Don't proceed without token for GitHub sources
        console.log(chalk.red('❌ Cannot update without GITHUB_TOKEN'));
        process.exit(1);
      }

      // For Yarn v2+, configure git to use the token
      if (packageManager === 'yarn' && yarnVersion >= 2) {
        spinner.start('Configuring git authentication...');
        try {
          // Set up git credential helper to use the token
          // This configures git to use the token for github.com URLs
          await execa('git', [
            'config',
            '--global',
            'url.https://x-access-token:' + env.GITHUB_TOKEN + '@github.com/.insteadOf',
            'https://github.com/'
          ], { stdio: 'pipe' });

          spinner.succeed('Git authentication configured (will be cleaned up after)');
        } catch (error) {
          spinner.warn('Could not configure git authentication');
          console.log(chalk.yellow('\n⚠️  Manual Setup Required'));
          console.log(chalk.dim('   Run this command to allow Yarn to access private repos:'));
          console.log(chalk.cyan(`   git config --global url."https://x-access-token:${env.GITHUB_TOKEN}@github.com/".insteadOf "https://github.com/"`));
          console.log('');
        }
      }
    }

    // Execute update
    spinner.start(`Updating to latest version...`);
    console.log(chalk.dim(`   Command: ${updateCommand} ${updateArgs.join(' ')}\n`));

    let gitConfigSet = false;
    let updateOutput = '';
    try {
      const result = await execa(updateCommand, updateArgs, {
        cwd,
        env,
        stdio: 'inherit' // Show output in real-time
      });
      updateOutput = result.stdout || '';
      spinner.succeed(chalk.green('✨ Update completed successfully!'));
      gitConfigSet = true;
    } catch (error) {
      spinner.fail('Update failed');

      if (error.stderr && error.stderr.includes('401')) {
        console.log(chalk.red('\n❌ Authentication Error'));
        console.log(chalk.dim('   Set GITHUB_TOKEN environment variable:'));
        console.log(chalk.dim('   export GITHUB_TOKEN=your_token_here'));
        console.log(chalk.dim('   Find token in 1Password: nf-e2e-toolkit-access'));
      } else {
        console.log(chalk.red('\n❌ Error:'), error.message);
        if (error.stderr) {
          console.log(chalk.dim(error.stderr));
        }
      }

      // Cleanup git config before exiting
      if (source.type === 'github' && packageManager === 'yarn' && yarnVersion >= 2) {
        try {
          await execa('git', ['config', '--global', '--unset', 'url.https://x-access-token:' + env.GITHUB_TOKEN + '@github.com/.insteadOf'], { stdio: 'pipe' });
        } catch (e) {
          // Ignore cleanup errors
        }
      }

      process.exit(1);
    }

    // Cleanup git config after successful update
    if (gitConfigSet && source.type === 'github' && packageManager === 'yarn' && yarnVersion >= 2) {
      spinner.start('Cleaning up git configuration...');
      try {
        await execa('git', ['config', '--global', '--unset', 'url.https://x-access-token:' + env.GITHUB_TOKEN + '@github.com/.insteadOf'], { stdio: 'pipe' });
        spinner.succeed('Git configuration cleaned up');
      } catch (error) {
        spinner.warn('Could not cleanup git config');
        console.log(chalk.dim('   You may want to remove it manually:'));
        console.log(chalk.cyan('   git config --global --unset url.https://x-access-token:TOKEN@github.com/.insteadOf'));
      }
    }

    // Get new version and verify update
    spinner.start('Verifying update...');
    try {
      const newVersion = await getToolkitVersion(cwd);

      if (newVersion) {
        if (currentVersion && currentVersion === newVersion) {
          spinner.info(`Already at latest version: ${chalk.green(newVersion)}`);
          console.log(chalk.dim('   No update was needed'));
        } else if (currentVersion) {
          spinner.succeed(`Updated: ${chalk.dim(currentVersion)} → ${chalk.green(newVersion)}`);
        } else {
          spinner.succeed(`Installed version: ${chalk.green(newVersion)}`);
        }
      } else {
        spinner.warn('Could not verify version - package not found in node_modules');
        console.log(chalk.yellow('\n⚠️  The package may not have been installed correctly'));
        console.log(chalk.dim('   Check your package.json and node_modules directory'));
      }
    } catch (error) {
      spinner.warn('Could not verify version');
      console.log(chalk.dim(`   Error: ${error.message}`));
    }

    // Success message
    console.log(chalk.green('\n✅ nf-e2e-testing-toolkit has been updated!\n'));

    // Show next steps
    console.log(chalk.cyan('Next steps:'));
    console.log(chalk.dim('   Run your tests:'));
    console.log(chalk.cyan('     $ yarn nf-e2e start'));
    console.log(chalk.cyan('     $ yarn nf-e2e test\n'));

  } catch (error) {
    console.error(chalk.red('\n❌ Error:'), error.message);
    process.exit(1);
  }
}

module.exports = update;

// Run if called directly
if (require.main === module) {
  update().catch((error) => {
    console.error(chalk.red('Error:'), error.message);
    process.exit(1);
  });
}
