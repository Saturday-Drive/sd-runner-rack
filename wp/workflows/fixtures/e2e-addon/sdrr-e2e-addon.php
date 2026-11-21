<?php
/**
 * Plugin Name: sdrr E2E add-on fixture
 * Description: A tiny Ninja Forms add-on for wp/workflows/test-rack-e2e-image.sh: rack-e2e.yml installs the image's pinned Ninja Forms core before it, and its spec checks core is active and that the add-on's licence/update check to ninjaforms.com (blocked on the rack) leaves no PHP warning in debug.log.
 * Version: 1.0.0
 * Requires Plugins: ninja-forms
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

// Every outbound HTTP API request (WP_HTTP_BLOCK_EXTERNAL answers each with a
// WP_Error, and http_api_debug still fires), so the spec can see that the
// update check to ninjaforms.com really ran and failed quietly.
add_action( 'http_api_debug', function ( $response, $context, $class, $args, $url ) {
	$seen   = get_option( 'sdrr_addon_http', array() );
	$seen[] = array(
		'url'   => $url,
		'error' => is_wp_error( $response ) ? $response->get_error_code() : '',
	);
	update_option( 'sdrr_addon_http', array_slice( $seen, -50 ), false );
}, 10, 5 );

// What every real add-on does (e.g. ninja-forms-zapier): register with core's
// EDD licence and update client. Its EDD_SL_Plugin_Updater then asks
// https://ninjaforms.com/update-check/ for a new version whenever WordPress
// checks plugin updates (wp-admin pages, cron).
add_action( 'plugins_loaded', function () {
	if ( class_exists( 'NF_Extension_Updater' ) ) {
		new NF_Extension_Updater( 'sdrr E2E add-on fixture', '1.0.0', 'Saturday Drive', __FILE__, 'sdrr_e2e_addon' );
	}
} );

// A front-end marker that needs core: [sdrr_addon] renders core's version.
add_shortcode( 'sdrr_addon', function () {
	return '<p id="sdrr-addon">add-on on Ninja Forms ' . esc_html( function_exists( 'Ninja_Forms' ) ? Ninja_Forms::VERSION : 'missing' ) . '</p>';
} );
