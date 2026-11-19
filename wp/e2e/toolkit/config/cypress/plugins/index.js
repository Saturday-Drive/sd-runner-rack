/// <reference types="cypress" />
// ***********************************************************
// This example plugins/index.js can be used to load plugins
//
// You can change the location of this file or turn off loading
// the plugins file with the 'pluginsFile' configuration option.
//
// You can read more here:
// https://on.cypress.io/plugins-guide
// ***********************************************************

// This function is called when a project is opened or re-opened (e.g. due to
// the project's config changing)

const pdfVisualRegression = require('./pdf-visual-regression');
const pdfAccessibility = require('./pdf-accessibility');

/**
 * @type {Cypress.PluginConfig}
 */
 module.exports = ( on, config ) => {
	// `on` is used to hook into various events Cypress emits
	// `config` is the resolved Cypress config

  on('task', {
    log(message) {
      console.log(message);
      return null;
    },
    // PDF Visual Regression tasks
    convertPdfToImages: pdfVisualRegression.convertPdfToImages,
    compareImages: pdfVisualRegression.compareImages,
    updateBaseline: pdfVisualRegression.updateBaseline,
    waitForPdf: pdfVisualRegression.waitForPdf,
    cleanDownloadsFolder: pdfVisualRegression.cleanDownloadsFolder,
    // PDF Accessibility tasks
    analyzePdfAccessibility: pdfAccessibility.analyzePdfAccessibility,
    checkPdfHasText: pdfAccessibility.checkPdfHasText,
    extractPdfTextContent: pdfAccessibility.extractPdfTextContent,
    checkPdfTextContent: pdfAccessibility.checkPdfTextContent,
    checkPdfMetadata: pdfAccessibility.checkPdfMetadata,
    checkPdfTagged: pdfAccessibility.checkPdfTagged,
    /**
     * Rotate the Ninja Forms Views token secret
     * Used for testing token refresh functionality
     */
    rotateSecret() {
      const { execSync } = require('child_process');
      try {
        // Use wp-env to run the secret rotation
        execSync('npx wp-env run cli wp eval "NinjaForms\\Blocks\\Authentication\\SecretStore::rotate();"', {
          stdio: 'inherit'
        });
        console.log('✓ Secret rotated successfully');
        return null;
      } catch (error) {
        console.error('Failed to rotate secret:', error.message);
        throw error;
      }
    },
  });
  on('before:browser:launch', (browser = {}, launchOptions) => {
    console.log(launchOptions.args)
    if (browser.name === 'chrome') {
      launchOptions.args.push('--disable-gpu')
    }
    return launchOptions
  });
  return config;
};