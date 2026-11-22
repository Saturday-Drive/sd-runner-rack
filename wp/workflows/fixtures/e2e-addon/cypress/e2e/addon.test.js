// The add-on fixture's spec (wp/workflows/test-rack-e2e-image.sh): what
// rack-e2e.yml promises a Ninja Forms add-on on the rack. Core is the image's
// pinned Ninja Forms, installed and activated before the add-on; the
// add-on's update check to ninjaforms.com (blocked: WP_HTTP_BLOCK_EXTERNAL)
// fails quietly, with no PHP warning in debug.log.
import { login } from "../support/util";
import { coreDir, wp } from "./util-addon";

describe( "rack-e2e add-on fixture", () => {
	it( "runs on the image's Ninja Forms core, active, a copy in the job's site", () => {
		wp( "plugin list --status=active --field=name" ).its( "stdout" ).then( ( out ) => {
			const active = out.split( "\n" );
			expect( active ).to.include( "ninja-forms" );
			expect( active ).to.include( Cypress.env( "pluginSlug" ) );
		} );
		wp( "plugin get ninja-forms --field=version" ).its( "stdout" ).should( "match", /^3\.\d+\.\d+$/ );
		const dir = `${ coreDir() }/wp-content/plugins/ninja-forms`;
		cy.exec( `test -d ${ dir } && test ! -L ${ dir } && test -w ${ dir }/ninja-forms.php` ).its( "code" ).should( "eq", 0 );
	} );

	it( "serves a page that needs core", () => {
		wp( "post create --post_type=page --post_status=publish --post_name=sdrr-addon --post_title=sdrr-addon --post_content='[sdrr_addon]'" );
		cy.visit( "/sdrr-addon/" );
		cy.get( "#sdrr-addon" ).should( "contain", "add-on on Ninja Forms 3." );
	} );

	it( "checks ninjaforms.com for updates from wp-admin and cron without a PHP warning", () => {
		const log = `${ coreDir() }/wp-content/debug.log`;
		cy.exec( `: > ${ log }` );
		// A fresh check: WordPress's transient, the EDD updater's cached answer
		// (edd_sl_* options: the earlier `wp plugin list` already asked once)
		// and the request log all cleared.
		wp( `eval 'global $wpdb; foreach ( $wpdb->get_col( "SELECT option_name FROM $wpdb->options" ) as $k ) { if ( 0 === strpos( $k, "edd_sl_" ) ) { delete_option( $k ); } } delete_site_transient( "update_plugins" ); delete_option( "sdrr_addon_http" );'` );
		login();
		for ( const page of [ "wp-admin/plugins.php", "wp-admin/update-core.php", "wp-admin/admin.php?page=ninja-forms", "wp-admin/" ] ) {
			cy.visit( page );
			cy.get( "#wpadminbar" ).should( "exist" );
		}
		// Every due event except Ninja Forms core's own background-process
		// healthcheck. Core queues an update-fields batch when it's activated
		// (its loopback dispatch from wp-cli has no logged-in nonce, so
		// admin-ajax refuses it with a 400, on any site), and while that batch
		// is queued the healthcheck processes it and ends in wp_die()
		// (includes/Libraries/BackgroundProcessing/classes/wp-background-process.php
		// handle()). WP-CLI turns that into "Error:" and exit 1 before the
		// remaining events run; over HTTP (wp-cron.php) it just ends the
		// request. That's core under WP-CLI, not the update check this spec is
		// about, and it failed this test's first attempt on every run until it
		// was excluded (a Cypress retry passed only because the first attempt
		// had already run the event, so it wasn't due any more).
		wp( "cron event run --due-now --exclude=wp_nf_update_fields_cron" );
		wp( `eval 'wp_update_plugins();'` );
		// The add-on's EDD updater really asked ninjaforms.com (its health check of
		// https://ninjaforms.com comes first; with that refused it stops there and
		// caches the miss), and WordPress refused the request.
		wp( "option get sdrr_addon_http --format=json" ).its( "stdout" ).then( ( out ) => {
			const calls = JSON.parse( out ).filter( ( c ) => /^https:\/\/ninjaforms\.com(\/|$)/.test( c.url ) );
			expect( calls.length, "requests to ninjaforms.com" ).to.be.greaterThan( 0 );
			for ( const c of calls ) expect( c.error ).to.equal( "http_request_not_executed" );
		} );
		cy.exec( `cat ${ log }` ).its( "stdout" ).then( ( text ) => {
			cy.log( text === "" ? "debug.log: empty" : `debug.log:\n${ text }` );
			expect( text ).not.to.match( /PHP (Warning|Fatal error|Parse error)/ );
			expect( text ).not.to.match( /ninjaforms\.com|update-check/i );
		} );
	} );

	// WordPress 7.0+ wp-admin uses cross-document view transitions, and
	// Electron 33 (Cypress 14.5.4's browser) crashed its renderer on such
	// navigations (docs/SANDBOX.md): before rack-e2e.yml switched them off
	// for Electron, this crashed it on 4 of 4 runs with 25 round trips, most
	// within the first two. Chrome for Testing runs it with them on.
	it( "navigates between Ninja Forms' dashboard and wp-admin ten times without a renderer crash", () => {
		login();
		for ( let i = 0; i < 10; i++ ) {
			cy.visit( "wp-admin/admin.php?page=ninja-forms" );
			cy.get( "#wpadminbar" ).should( "exist" );
			cy.visit( "wp-admin/" );
			cy.get( "#wpadminbar" ).should( "exist" );
		}
	} );
} );
