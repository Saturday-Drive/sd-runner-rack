#!/usr/bin/env node

/**
 * Cleanup command - Clean up test environment
 */

const path = require('path');
const chalk = require('chalk');
const ora = require('ora');
const execa = require('execa');
const fs = require('fs-extra');
const inquirer = require('inquirer');

async function cleanup(options = {}) {
  console.log(chalk.bold('\n🧹 Cleaning up E2E Test Environment\n'));

  const cwd = process.cwd();

  // Calculate project hash for this directory (same as start.js)
  const crypto = require('crypto');
  const projectHash = crypto.createHash('md5').update(cwd).digest('hex');

  // Auto mode: cleanup artifacts, cache, and optionally database
  const isAutoMode = options.auto;

  // If no options specified and not in auto mode, ask what to clean
  let cleanRepos = options.repos || options.all;
  let cleanEnv = options.env || options.all;
  let destroyEnv = options.destroy;

  if (isAutoMode) {
    // Auto mode defaults: clean artifacts, results, cache
    options.artifacts = true;
    options.results = true;
    options.cache = true;
    // Reset database if requested
    options.resetDb = options.resetDb || false;
    console.log(chalk.cyan('Auto cleanup mode enabled'));
    console.log(chalk.dim('   Will clean: artifacts, results, cache' + (options.resetDb ? ', database' : '')));
    console.log('');
  } else if (!options.repos && !options.env && !options.all && !options.destroy && !options.artifacts && !options.results && !options.cache && !options.resetDb && !options.docker) {
    const answers = await inquirer.prompt([
      {
        type: 'checkbox',
        name: 'cleanupItems',
        message: 'What would you like to clean up?',
        choices: [
          { name: 'WordPress environment (stop wp-env)', value: 'env' },
          { name: 'Destroy environment (stop + remove containers/volumes)', value: 'destroy' },
          { name: 'Reset database only (keep containers running)', value: 'resetDb' },
          { name: 'Cloned repositories', value: 'repos' },
          { name: 'Cypress artifacts (videos, screenshots)', value: 'artifacts' },
          { name: 'Test results', value: 'results' },
          { name: 'Downloaded plugins cache', value: 'cache' },
          { name: 'Cypress binary cache (~/.cache/Cypress)', value: 'cypressCache' },
          { name: 'Docker orphaned containers and volumes', value: 'docker' },
        ],
        default: ['artifacts', 'results'],
      },
    ]);

    cleanEnv = answers.cleanupItems.includes('env');
    destroyEnv = answers.cleanupItems.includes('destroy');
    cleanRepos = answers.cleanupItems.includes('repos');
    const cleanArtifacts = answers.cleanupItems.includes('artifacts');
    const cleanResults = answers.cleanupItems.includes('results');
    const cleanCache = answers.cleanupItems.includes('cache');
    const cleanCypressCache = answers.cleanupItems.includes('cypressCache');
    const resetDb = answers.cleanupItems.includes('resetDb');
    const cleanDocker = answers.cleanupItems.includes('docker');

    if (cleanArtifacts) {
      options.artifacts = true;
    }
    if (cleanResults) {
      options.results = true;
    }
    if (cleanCache) {
      options.cache = true;
    }
    if (cleanCypressCache) {
      options.cypressCache = true;
    }
    if (resetDb) {
      options.resetDb = true;
    }
    if (cleanDocker) {
      options.docker = true;
    }
  }

  try {
    // Reset database only (keep containers running)
    if (options.resetDb && !destroyEnv) {
      const spinner = ora('Resetting WordPress database...').start();

      try {
        // Check if snapshot exists
        const snapshotPath = path.join(cwd, '.wp-snapshots', 'base-snapshot.sql');

        if (await fs.pathExists(snapshotPath)) {
          spinner.text = 'Restoring database from snapshot...';

          // Copy snapshot into container
          const { stdout } = await execa('docker', ['ps', '--format', '{{.Names}}', '--filter', `name=${projectHash}`, '--filter', 'name=wordpress'], {
            stdio: 'pipe',
            reject: false
          });

          const containerName = stdout.trim().split('\n').find(name => name.includes('wordpress') && !name.includes('tests'));

          if (containerName) {
            // Copy snapshot to container
            await execa('docker', ['cp', snapshotPath, `${containerName}:/tmp/base-snapshot.sql`], {
              stdio: 'pipe',
              reject: false
            });

            // Import snapshot
            await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'db', 'import', '/tmp/base-snapshot.sql'], {
              cwd,
              stdio: 'pipe',
              reject: false
            });

            // Flush rewrite rules
            await execa('npx', ['@wordpress/env', 'run', 'cli', 'wp', 'rewrite', 'flush'], {
              cwd,
              stdio: 'pipe',
              reject: false
            });

            spinner.succeed('Database reset from snapshot');
          } else {
            spinner.warn('Could not find WordPress container for snapshot restoration');
          }
        } else {
          // No snapshot, use clean all
          spinner.text = 'Resetting database (no snapshot found)...';
          await execa('npx', ['@wordpress/env', 'clean', 'all'], {
            cwd,
            stdio: 'pipe',
            reject: false
          });
          spinner.succeed('Database reset (fresh install)');
        }
      } catch (error) {
        spinner.warn('Database reset failed: ' + error.message);
      }
    }

    // Destroy WordPress environment (removes containers, volumes, and data)
    if (destroyEnv) {
      const spinner = ora('Destroying WordPress environment...').start();

      try {
        await execa('npx', ['@wordpress/env', 'destroy'], {
          cwd,
          stdio: 'pipe',
          // wp-env destroy may prompt for confirmation, pass 'y' to stdin
          input: 'y\n'
        });
        spinner.succeed('Environment destroyed (containers, volumes, and data removed)');
      } catch (error) {
        // wp-env destroy might fail if nothing to destroy
        spinner.info('Environment already destroyed or not found');
      }

      // Also remove project-specific wp-env cache
      const os = require('os');
      const wpEnvProjectCacheDir = path.join(os.homedir(), 'wp-env', projectHash);

      if (await fs.pathExists(wpEnvProjectCacheDir)) {
        spinner.text = 'Removing wp-env cache...';
        try {
          await fs.remove(wpEnvProjectCacheDir);
          spinner.succeed('Environment destroyed and cache removed');
        } catch (wpEnvError) {
          if (wpEnvError.code === 'EACCES' || wpEnvError.code === 'EPERM') {
            try {
              await execa('sudo', ['rm', '-rf', wpEnvProjectCacheDir], { stdio: 'pipe', timeout: 10000, reject: false });
              spinner.succeed('Environment destroyed and cache removed (with sudo)');
            } catch (sudoError) {
              spinner.warn('Environment destroyed but could not remove cache');
            }
          }
        }
      }
    }
    // Clean WordPress environment (just stop)
    else if (cleanEnv && !options.resetDb) {
      const spinner = ora('Stopping WordPress environment...').start();
      await execa('npx', ['@wordpress/env', 'stop'], { cwd, reject: false });
      spinner.succeed('WordPress environment stopped');
    }

    // Clean up cloned repositories
    if (cleanRepos) {
      const spinner = ora('Removing cloned repositories...').start();
      const reposDir = path.join(cwd, 'addon-cypress-tests');
      if (await fs.pathExists(reposDir)) {
        await fs.remove(reposDir);
        spinner.succeed('Cloned repositories removed');
      } else {
        spinner.info('No cloned repositories found');
      }
    }

    // Clean up Cypress artifacts
    if (options.artifacts || options.all) {
      const spinner = ora('Removing Cypress artifacts...').start();

      const artifactsDir = path.join(cwd, 'cypress-artifacts');
      const videosDir = path.join(cwd, 'cypress', 'videos');
      const screenshotsDir = path.join(cwd, 'cypress', 'screenshots');

      const removed = [];

      if (await fs.pathExists(artifactsDir)) {
        await fs.remove(artifactsDir);
        removed.push('cypress-artifacts');
      }
      if (await fs.pathExists(videosDir)) {
        await fs.remove(videosDir);
        removed.push('videos');
      }
      if (await fs.pathExists(screenshotsDir)) {
        await fs.remove(screenshotsDir);
        removed.push('screenshots');
      }

      if (removed.length > 0) {
        spinner.succeed(`Removed: ${removed.join(', ')}`);
      } else {
        spinner.info('No artifacts found');
      }
    }

    // Clean up test results
    if (options.results || options.all) {
      const spinner = ora('Removing test results...').start();
      const resultsFile = path.join(cwd, 'test-results.txt');

      if (await fs.pathExists(resultsFile)) {
        await fs.remove(resultsFile);
        spinner.succeed('Test results removed');
      } else {
        spinner.info('No test results found');
      }
    }

    // Clean up downloaded plugins cache
    if (options.cache || options.all) {
      const spinner = ora('Removing downloaded plugins cache...').start();
      const cacheDir = path.join(cwd, '.nf-e2e-cache');

      if (await fs.pathExists(cacheDir)) {
        await fs.remove(cacheDir);
        spinner.succeed('Plugin cache removed');
      } else {
        spinner.info('No plugin cache found');
      }
    }

    // Clean up Cypress binary cache
    if (options.cypressCache || options.all) {
      const spinner = ora('Removing Cypress binary cache...').start();

      try {
        const os = require('os');
        const platform = os.platform();
        let cypressCacheDir;

        // Determine Cypress cache location based on platform
        if (platform === 'win32') {
          cypressCacheDir = path.join(process.env.LOCALAPPDATA || '', 'Cypress', 'Cache');
        } else {
          // Linux and macOS
          cypressCacheDir = path.join(os.homedir(), '.cache', 'Cypress');
        }

        if (await fs.pathExists(cypressCacheDir)) {
          const { stdout } = await execa('du', ['-sh', cypressCacheDir], {
            stdio: 'pipe',
            reject: false
          });
          const size = stdout.split('\t')[0];

          await fs.remove(cypressCacheDir);
          spinner.succeed(`Cypress binary cache removed (freed ${size})`);

          // Inform user they need to reinstall Cypress
          console.log(chalk.yellow('   ⚠️  Cypress binary removed - will be re-downloaded on next test run'));
        } else {
          spinner.info('No Cypress cache found');
        }
      } catch (error) {
        spinner.warn('Could not clean Cypress cache: ' + error.message);
      }
    }

    // Clean up Docker orphaned resources
    if (options.docker || options.all) {
      const spinner = ora('Cleaning up orphaned Docker resources...').start();

      try {
        // Remove orphaned containers (wp-env specific)
        const { stdout: orphanedContainers } = await execa('docker', [
          'ps', '-a', '--filter', 'status=exited',
          '--filter', 'label=com.docker.compose.project',
          '--format', '{{.ID}}'
        ], {
          stdio: 'pipe',
          reject: false
        });

        if (orphanedContainers.trim()) {
          const containerIds = orphanedContainers.trim().split('\n').filter(id => id);
          if (containerIds.length > 0) {
            await execa('docker', ['rm', ...containerIds], { stdio: 'pipe', reject: false });
            spinner.text = `Removed ${containerIds.length} orphaned container(s)`;
          }
        }

        // Prune orphaned volumes (only wp-env related)
        await execa('docker', ['volume', 'prune', '--force'], { stdio: 'pipe', reject: false });

        // Prune orphaned networks
        await execa('docker', ['network', 'prune', '--force'], { stdio: 'pipe', reject: false });

        spinner.succeed('Docker resources cleaned');
      } catch (error) {
        spinner.warn('Could not clean all Docker resources');
      }
    }

    // Clean up build cache hash file
    const buildCacheHash = path.join(cwd, '.build-cache-hash');
    if (await fs.pathExists(buildCacheHash) && (options.cache || options.all)) {
      await fs.remove(buildCacheHash);
    }

    // Clean up environment state file
    const envStatePath = path.join(cwd, '.e2e-env-state');
    if (await fs.pathExists(envStatePath) && (options.all || destroyEnv)) {
      await fs.remove(envStatePath);
    }

    console.log(chalk.green('\n✅ Cleanup complete!\n'));

  } catch (error) {
    console.error(chalk.red('\n❌ Error during cleanup:'), error.message);
    process.exit(1);
  }
}

module.exports = cleanup;

// Allow running directly
if (require.main === module) {
  cleanup(require('minimist')(process.argv.slice(2))).catch(console.error);
}
