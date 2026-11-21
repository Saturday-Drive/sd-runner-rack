// The wp-e2e smoke test's second spec file. Cypress opens each spec file in
// a new tab of the running browser and resets the browser's state first;
// Chrome 158 with any Cypress before 16.3.0 stops right there ("* is not a
// valid URL", cypress-io/cypress#35195). One spec per run never showed it,
// so every browser run in images/test-wp-e2e-smoke.sh has two files.
describe('wp-e2e: a second spec file in the same run', () => {
	it('serves the front page again in the new tab', () => {
		cy.visit('/');
		cy.get('body').should('have.class', 'wp-theme-' + Cypress.env('THEME'));
	});
});
