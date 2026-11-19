#!/usr/bin/env node

/**
 * Init command - Initialize a new test suite for an addon
 */

const path = require('path');
const fs = require('fs-extra');
const chalk = require('chalk');
const ora = require('ora');
const inquirer = require('inquirer');

async function init(addonName) {
  console.log(chalk.bold(`\n📝 Initializing test suite for ${chalk.cyan(addonName)}\n`));

  const cwd = process.cwd();
  const cypressDir = path.join(cwd, 'cypress', 'e2e', addonName);

  // Check if already exists
  if (await fs.pathExists(cypressDir)) {
    const { overwrite } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'overwrite',
        message: `Test suite for ${addonName} already exists. Overwrite?`,
        default: false,
      },
    ]);

    if (!overwrite) {
      console.log(chalk.yellow('Aborted.'));
      return;
    }
  }

  const answers = await inquirer.prompt([
    {
      type: 'input',
      name: 'pluginSlug',
      message: 'Plugin slug (for activation):',
      default: addonName,
    },
    {
      type: 'confirm',
      name: 'includeBeforeTest',
      message: 'Include before-test setup file?',
      default: true,
    },
    {
      type: 'checkbox',
      name: 'testTypes',
      message: 'What types of tests do you want to create?',
      choices: [
        { name: 'Form submission test', value: 'submission' },
        { name: 'Settings/configuration test', value: 'settings' },
        { name: 'Integration test', value: 'integration' },
        { name: 'Custom test', value: 'custom' },
      ],
      default: ['submission', 'settings'],
    },
  ]);

  const spinner = ora('Creating test files...').start();

  try {
    // Create directory
    await fs.ensureDir(cypressDir);

    // Create before-test file if requested
    if (answers.includeBeforeTest) {
      const beforeTestPath = path.join(cypressDir, '00-before-test.test.js');
      await fs.writeFile(beforeTestPath, `describe('${addonName} - Before Test Setup', () => {
  before(() => {
    // Activate the plugin
    cy.exec(\`npx wp-env run cli wp plugin activate ${answers.pluginSlug}\`, {
      env: process.env,
    });

    // Wait for activation
    cy.wait(1000);

    // Visit admin to ensure activation
    cy.visit('/wp-admin');
    cy.get('body.wp-admin').should('exist');
  });

  it('should have plugin activated', () => {
    cy.exec(\`npx wp-env run cli wp plugin is-active ${answers.pluginSlug}\`, {
      env: process.env,
    }).then((result) => {
      expect(result.code).to.equal(0);
    });
  });
});
`);
    }

    // Create test files based on selected types
    if (answers.testTypes.includes('submission')) {
      const submissionTestPath = path.join(cypressDir, '01-form-submission.test.js');
      await fs.writeFile(submissionTestPath, `describe('${addonName} - Form Submission', () => {
  beforeEach(() => {
    cy.visit('/wp-admin/admin.php?page=ninja-forms');
  });

  it('should create a form with ${addonName} integration', () => {
    // TODO: Implement form creation test
    cy.get('.nf-builder').should('exist');
  });

  it('should submit form successfully', () => {
    // TODO: Implement submission test
  });
});
`);
    }

    if (answers.testTypes.includes('settings')) {
      const settingsTestPath = path.join(cypressDir, '02-settings.test.js');
      await fs.writeFile(settingsTestPath, `describe('${addonName} - Settings', () => {
  beforeEach(() => {
    cy.visit('/wp-admin/admin.php?page=nf-settings');
  });

  it('should display ${addonName} settings', () => {
    // TODO: Implement settings visibility test
  });

  it('should save settings successfully', () => {
    // TODO: Implement settings save test
  });
});
`);
    }

    if (answers.testTypes.includes('integration')) {
      const integrationTestPath = path.join(cypressDir, '03-integration.test.js');
      await fs.writeFile(integrationTestPath, `describe('${addonName} - Integration', () => {
  it('should integrate with Ninja Forms core', () => {
    // TODO: Implement integration test
  });

  it('should handle API requests correctly', () => {
    // TODO: Implement API test
  });
});
`);
    }

    if (answers.testTypes.includes('custom')) {
      const customTestPath = path.join(cypressDir, '04-custom.test.js');
      await fs.writeFile(customTestPath, `describe('${addonName} - Custom Tests', () => {
  it('should pass custom test', () => {
    // TODO: Implement custom test
  });
});
`);
    }

    // Create fixtures directory
    const fixturesDir = path.join(cwd, 'cypress', 'fixtures', addonName);
    await fs.ensureDir(fixturesDir);

    // Create example fixture
    await fs.writeJson(
      path.join(fixturesDir, 'example.json'),
      {
        testData: 'Example fixture data',
        addonName: addonName,
      },
      { spaces: 2 }
    );

    spinner.succeed('Test suite created!');

    console.log(chalk.green('\n✅ Test suite initialized!\n'));
    console.log(chalk.bold('Created files:'));
    console.log(`  ${chalk.cyan(path.relative(cwd, cypressDir))}/`);
    if (answers.includeBeforeTest) {
      console.log(`    ├─ ${chalk.green('00-before-test.test.js')}`);
    }
    answers.testTypes.forEach((type, index) => {
      const fileName =
        type === 'submission' ? '01-form-submission.test.js' :
        type === 'settings' ? '02-settings.test.js' :
        type === 'integration' ? '03-integration.test.js' :
        '04-custom.test.js';
      console.log(`    ├─ ${chalk.green(fileName)}`);
    });
    console.log(`  ${chalk.cyan(path.relative(cwd, fixturesDir))}/`);
    console.log(`    └─ ${chalk.green('example.json')}`);
    console.log('');
    console.log(chalk.bold('Next steps:'));
    console.log('  1. Edit the test files with your specific test cases');
    console.log('  2. Run tests:');
    console.log(chalk.cyan(`     $ nf-e2e test --addon ${addonName}`));
    console.log('');

  } catch (error) {
    spinner.fail('Failed to create test suite');
    console.error(chalk.red('\n❌ Error:'), error.message);
    process.exit(1);
  }
}

module.exports = init;

// Allow running directly
if (require.main === module) {
  const addonName = process.argv[2];
  if (!addonName) {
    console.error(chalk.red('Error: Please provide an addon name'));
    console.log('Usage: nf-e2e init <addon-name>');
    process.exit(1);
  }
  init(addonName).catch(console.error);
}
