// Like the add-ons' licence spec (050-verify-licenses): it needs a licence
// key and ninjaforms.com, so it can't pass on the rack. rack-e2e.yml's
// exclude-spec (cypress/**/*verify-licenses*) must keep it out of the run;
// if it runs, it fails.
describe( "licence (hosted only)", () => {
	it( "has a licence key", () => {
		expect( Cypress.env( "licenseKey" ), "licenseKey" ).not.be.empty;
	} );
} );
