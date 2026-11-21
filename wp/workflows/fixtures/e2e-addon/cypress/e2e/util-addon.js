// A helper, not a spec: named util-*.js like the add-ons' helpers, so the
// toolkit's excludeSpecPattern skips it even under spec cypress/e2e/**/*.js
// and with exclude-spec set (rack-e2e.yml keeps the toolkit's excludes).
// If Cypress ever ran it as a spec, the run would fail here.
if ( typeof describe === "function" && Cypress.spec.relative.endsWith( "util-addon.js" ) ) {
	throw new Error( "util-addon.js ran as a spec: the toolkit's excludes were dropped" );
}

export const precli = () => Cypress.env( "precli" );
/** The site's WordPress root, from the toolkit's wp-cli prefix (`env -C <core> `). */
export const coreDir = () => /^env -C (\S+) $/.exec( precli() )[ 1 ];
export const wp = ( args ) => cy.exec( `${ precli() }wp ${ args }` );
