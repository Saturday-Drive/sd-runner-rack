// A second spec file (wp/workflows/test-rack-e2e-image.sh): a run of more
// than one spec, as a plugin's suite is. Electron runs both; Chrome for
// Testing 158 with Cypress 14.5.4 stops at the second file, so the test runs
// Chrome on fixture.test.js alone.
describe( "rack-e2e fixture, second spec", () => {
	it( "still reaches the job's site", () => {
		cy.visit( "/" );
		cy.get( "body" ).should( "exist" );
		cy.exec( `${ Cypress.env( "precli" ) }wp plugin is-active ${ Cypress.env( "pluginSlug" ) }` ).its( "code" ).should( "eq", 0 );
	} );
} );
