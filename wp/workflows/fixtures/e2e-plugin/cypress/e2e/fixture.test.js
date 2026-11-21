// The fixture's spec (wp/workflows/test-rack-e2e-image.sh): what rack-e2e.yml
// promises a plugin's specs on the rack. The login helper and the
// cypress-plugin-tab import come from the toolkit's support files, which the
// toolkit's setup copied in and whose packages the E2E step linked in.
import { login } from "../support/util";

const precli = Cypress.env( "precli" );

describe( "rack-e2e fixture", () => {
	it( "gets a wp-cli prefix that runs in the job's own site", () => {
		expect( precli ).to.match( /^env -C \/\S+\/core $/ );
		cy.exec( `${ precli }wp option get siteurl` ).its( "stdout" ).should( "eq", Cypress.config( "baseUrl" ) );
	} );

	it( "runs a wp-env style relative seed path from the WordPress root", () => {
		cy.exec( `${ precli }wp eval-file wp-content/plugins/${ Cypress.env( "pluginSlug" ) }/cypress/seed.php` )
			.its( "stdout" ).should( "match", /^seeded page \d+/ );
		cy.visit( "/sdrr-fixture/" );
		cy.get( "#sdrr-fixture" ).should( "contain", "served by the sdrr E2E fixture plugin" );
	} );

	it( "has the checkout installed and active as the plugin", () => {
		login();
		cy.visit( "wp-admin/plugins.php" );
		// data-plugin is "<directory>/<main file>" (data-slug comes from the plugin's name,
		// so it differs when the checkout is installed as another slug, e.g. ninja-forms).
		cy.get( `tr[data-plugin^="${ Cypress.env( "pluginSlug" ) }/"]` ).should( "have.class", "active" );
	} );

	it( "sees no token in its environment or config", () => {
		expect( Cypress.env( "GITHUB_TOKEN" ) ).to.equal( "" );
		cy.exec( "env" ).its( "stdout" ).should( "not.match", /TOKEN=/ );
		// Nor did the site's PHP server, which started before the toolkit and Cypress.
		cy.exec( "tr '\\0' '\\n' < /proc/$(cat /tmp/sdrr-wp/server.pid)/environ" ).its( "stdout" )
			.should( "match", /^PATH=/m ).and( "not.match", /TOKEN=/ );
	} );
} );
