#!/usr/bin/env node

/**
 * Post-install script
 * Automatically sets up config files and environment for Cypress E2E tests
 */

const path = require('path');
const chalk = require('chalk');

async function postinstall() {
  // Check if we're in a consuming project (not the toolkit itself)
  const isConsumingProject = !process.env.npm_package_name ||
                             !process.env.npm_package_name.includes('e2e-testing-toolkit');

  if (!isConsumingProject) {
    console.log(chalk.yellow('⏭️  Skipping postinstall in toolkit development mode'));
    return;
  }

  console.log('');
  console.log(chalk.green('✅ Ninja Forms E2E Testing Toolkit installed successfully!'));
  console.log('');
  console.log(chalk.bold('📦 Setting up E2E testing environment...'));
  console.log('');

  try {
    const fs = require('fs-extra');

    // Find the project root (where package.json is)
    let projectRoot = process.cwd();

    // If we're in node_modules, go up to find the project root
    if (projectRoot.includes('node_modules')) {
      const parts = projectRoot.split(path.sep);
      const nodeModulesIndex = parts.lastIndexOf('node_modules');
      projectRoot = parts.slice(0, nodeModulesIndex).join(path.sep);
    }

    const { setupProject } = require('./index');

    console.log(chalk.cyan('   → Copying Cypress configuration files...'));
    await setupProject(projectRoot);

    console.log(chalk.green('   ✓ Cypress config files installed'));
    console.log(chalk.green('   ✓ WP-env configuration created'));
    console.log(chalk.green('   ✓ Cypress support files copied'));

    // Update .gitignore to exclude toolkit-generated files
    console.log(chalk.cyan('   → Updating .gitignore...'));
    const gitignorePath = path.join(projectRoot, '.gitignore');
    let gitignoreContent = '';
    let gitignoreExists = false;

    if (await fs.pathExists(gitignorePath)) {
      gitignoreContent = await fs.readFile(gitignorePath, 'utf8');
      gitignoreExists = true;
    }

    // Define the entries we want to add
    const e2eSection = `
# E2E Testing (nf-e2e-testing-toolkit)
# Toolkit-provided files (copied on yarn install, don't commit)
cypress/support/
cypress/plugins/
cypress/fixtures/
cypress.config.js
.wp-env.json

# WordPress environment data
.wp-env/

# E2E plugin cache
.nf-e2e-cache/

# Yarn cache
.yarn/
.yarnrc.yml

# Other test artifacts
cypress-artifacts/
test-results.txt
cypress.env.json
cypress-local.json
cypress-local.config.js

# NOTE:
# - cypress/e2e/*.test.js - Your actual test files (COMMIT)
# - cypress/videos/ - Test recordings (COMMIT for visual regression)
# - cypress/screenshots/ - Test screenshots (COMMIT for visual regression)
# All other cypress files are provided by the toolkit
`;

    // Check if we need to add the section - only check for the header comment
    const hasE2ESection = gitignoreContent.includes('# E2E Testing (nf-e2e-testing-toolkit)');

    if (!hasE2ESection) {
      // Add the section to .gitignore
      gitignoreContent = gitignoreContent.trim() + '\n' + e2eSection;
      await fs.writeFile(gitignorePath, gitignoreContent, 'utf8');

      if (gitignoreExists) {
        console.log(chalk.green('   ✓ Updated .gitignore with E2E testing entries'));
      } else {
        console.log(chalk.green('   ✓ Created .gitignore with E2E testing entries'));
      }
    } else {
      console.log(chalk.green('   ✓ .gitignore already configured'));
    }

    console.log('');

    console.log(chalk.bold('🎯 Quick Start:'));
    console.log('');
    console.log('  1. Configure your environment:');
    console.log(chalk.cyan('     $ yarn nf-e2e setup'));
    console.log('');
    console.log('  2. Start WordPress environment:');
    console.log(chalk.cyan('     $ yarn nf-e2e start'));
    console.log('');
    console.log('  3. Run tests:');
    console.log(chalk.cyan('     $ yarn nf-e2e test'));
    console.log('');
    console.log('  4. Clean up:');
    console.log(chalk.cyan('     $ yarn nf-e2e cleanup --auto'));
    console.log('');
    console.log(chalk.bold('🧹 Automated Cleanup Options:'));
    console.log('');
    console.log('  Auto cleanup (artifacts, cache):');
    console.log(chalk.cyan('     $ yarn nf-e2e cleanup --auto'));
    console.log('');
    console.log('  Reset database only:');
    console.log(chalk.cyan('     $ yarn nf-e2e cleanup --reset-db'));
    console.log('');
    console.log('  Full cleanup (destroy environment):');
    console.log(chalk.cyan('     $ yarn nf-e2e cleanup --destroy --all'));
    console.log('');
    console.log('  Pre-test database reset:');
    console.log(chalk.cyan('     $ yarn nf-e2e test --reset-db'));
    console.log('');
    console.log(chalk.bold('📚 Documentation:'));
    console.log('  https://github.com/Saturday-Drive/nf-e2e-testing-toolkit');
    console.log('');

  } catch (error) {
    console.error(chalk.red('❌ Error during postinstall:'), error.message);
    console.log('');
    console.log(chalk.yellow('⚠️  You can manually run setup with:'));
    console.log(chalk.cyan('   $ npx nf-e2e setup'));
    console.log('');
  }
}

postinstall().catch(console.error);
