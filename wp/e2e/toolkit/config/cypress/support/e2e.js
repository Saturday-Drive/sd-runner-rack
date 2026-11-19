// ***********************************************************
// This example support/index.js is processed and
// loaded automatically before your test files.
//
// This is a great place to put global configuration and
// behavior that modifies Cypress.
//
// You can change the location of this file or turn off
// automatically serving support files with the
// 'supportFile' configuration option.
//
// You can read more here:
// https://on.cypress.io/configuration
// ***********************************************************

import './commands';

// Import Cypress plugins
import 'cypress-axe';
import 'cypress-iframe';
import 'cypress-plugin-tab';
import 'cypress-real-events';

import * as wpEnvUtils from './util-wp-env';

// Make wp-env utilities globally available
Cypress.wpEnv = wpEnvUtils;

Cypress.on('uncaught:exception', (err, runnable) => {
	return false
});