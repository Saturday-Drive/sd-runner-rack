// Cypress config for the wp-e2e flavor's smoke test (images/test-wp-e2e-smoke.sh):
// two spec files (cypress/e2e/*.cy.js) against the WordPress that
// wp-e2e-setup serves inside the job's container. Test-only: never baked
// into an image.
const { defineConfig } = require('cypress');

module.exports = defineConfig({
	video: false,
	screenshotOnRunFailure: false,
	e2e: {
		baseUrl: process.env.SDRR_WP_E2E_URL,
		specPattern: 'cypress/e2e/*.cy.js',
		supportFile: false,
	},
});
