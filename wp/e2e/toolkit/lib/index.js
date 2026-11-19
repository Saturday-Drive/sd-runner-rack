/**
 * Ninja Forms E2E Testing Toolkit
 * Main library exports
 */

const path = require('path');
const fs = require('fs-extra');

/**
 * Get the path to bundled config files
 */
function getConfigPath(configName) {
  return path.join(__dirname, '..', 'config', configName);
}

/**
 * Get the path to bundled templates
 */
function getTemplatePath(templateName) {
  return path.join(__dirname, '..', 'templates', templateName);
}

/**
 * Get the path to bundled scripts
 */
function getScriptPath(scriptName) {
  return path.join(__dirname, '..', 'scripts', scriptName);
}

/**
 * Copy a config file to the target directory
 * @param {string} configName - Name of the config file
 * @param {string} targetDir - Target directory
 * @param {boolean} overwrite - Whether to overwrite existing files (default: false)
 */
async function copyConfig(configName, targetDir = process.cwd(), overwrite = false) {
  const sourcePath = getConfigPath(configName);
  const targetPath = path.join(targetDir, configName);

  await fs.copy(sourcePath, targetPath, { overwrite });
  return targetPath;
}

/**
 * Copy all necessary config files to a project
 * @param {string} targetDir - Target directory (default: current working directory)
 * @param {Object} options - Configuration options
 * @param {boolean} options.overwrite - Whether to overwrite existing files (default: false)
 * @param {boolean} options.overwriteSupport - Whether to overwrite cypress support files (default: true)
 */
async function setupProject(targetDir = process.cwd(), options = {}) {
  const { overwrite = false, overwriteSupport = true } = options;

  const configs = [
    'cypress.config.js',
    '.wp-env.json',
  ];

  const results = {};
  for (const config of configs) {
    try {
      const targetPath = await copyConfig(config, targetDir, overwrite);
      results[config] = { success: true, path: targetPath };
    } catch (error) {
      results[config] = { success: false, error: error.message };
    }
  }

  // Copy cypress support files (overwrite by default to get latest utilities)
  const cypressSupportSource = path.join(__dirname, '..', 'config', 'cypress');
  const cypressSupportTarget = path.join(targetDir, 'cypress');

  await fs.copy(cypressSupportSource, cypressSupportTarget, {
    overwrite: overwriteSupport,
    filter: (src) => !src.includes('example-tests')
  });

  results['cypress-support'] = {
    success: true,
    path: cypressSupportTarget,
    overwritten: overwriteSupport
  };

  return results;
}

/**
 * Get default Cypress configuration
 */
function getCypressConfig() {
  const configPath = getConfigPath('cypress.config.js');
  return require(configPath);
}

/**
 * Get default WP-env configuration
 */
function getWpEnvConfig() {
  const configPath = getConfigPath('.wp-env.json');
  return fs.readJsonSync(configPath);
}

// Export shared utilities
const utils = require('./utils');

module.exports = {
  getConfigPath,
  getTemplatePath,
  getScriptPath,
  copyConfig,
  setupProject,
  getCypressConfig,
  getWpEnvConfig,
  ...utils
};
