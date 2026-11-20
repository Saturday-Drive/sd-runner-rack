// The wp-e2e smoke spec: the baked WordPress, served by PHP's built-in
// server on 127.0.0.1, works end to end in a real browser with no network.
describe('wp-e2e: WordPress in the job', () => {
	it('serves the front page with the chosen theme', () => {
		cy.visit('/');
		cy.get('body').should('have.class', 'wp-theme-' + Cypress.env('THEME'));
	});

	it('logs in to wp-admin as admin / password', () => {
		cy.visit('/wp-login.php');
		// wp-login.php focuses and selects #user_login 200 ms after load
		// (wp_attempt_focus): typing before that loses the first characters.
		// Wait for the focus, then check what was typed.
		cy.get('#user_login').should('have.focus').type('admin').should('have.value', 'admin');
		cy.get('#user_pass').type('password', { log: false }).should('have.value', 'password');
		cy.get('#wp-submit').click();
		cy.location('pathname').should('eq', '/wp-admin/');
		cy.get('#wpadminbar').should('exist');
	});

	it('routes a pretty permalink and the REST API through the router', () => {
		cy.request('/wp-json/').its('body.url').should('eq', Cypress.config('baseUrl'));
		cy.request({ url: '/no-such-page/', failOnStatusCode: false }).its('status').should('eq', 404);
	});
});
