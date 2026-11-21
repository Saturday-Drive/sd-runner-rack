<?php
/**
 * Plugin Name: sdrr E2E fixture
 * Description: The plugin under test in wp/workflows/test-rack-e2e-image.sh: rack-e2e.yml's step scripts install it from the checkout, then Cypress checks it is served and active.
 * Version: 1.0.0
 */

// A front-end marker: [sdrr_fixture] renders this plugin's own text.
add_shortcode( 'sdrr_fixture', function () {
	return '<p id="sdrr-fixture">served by the sdrr E2E fixture plugin</p>';
} );
