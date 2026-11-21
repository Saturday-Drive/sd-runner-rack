<?php
/**
 * Plugin Name: sdrr offline WordPress.org API (rack E2E)
 * Description: The rack's E2E site blocks WordPress's external HTTP requests (WP_HTTP_BLOCK_EXTERNAL). WordPress.org's update and info API answers 503 here, so core's checks fail quietly instead of logging PHP warnings.
 *
 * A must-use plugin that wp-e2e-setup copies into the job's own WordPress
 * (<core>/wp-content/mu-plugins/) for browser E2E runs in the wp-e2e flavor
 * (docs/WP-TESTING.md 2.5). Tested by images/test-wp-e2e-setup.sh (offline,
 * the real PHP with stubs) and images/test-flavors-runtime.sh (the built
 * image: wp-admin pages and due cron events leave no warning in debug.log).
 *
 * Why: the site's wp-config.php sets WP_HTTP_BLOCK_EXTERNAL, so every request
 * to api.wordpress.org fails with a WP_Error. Core's update and info calls
 * (wp_version_check, wp_update_plugins, wp_update_themes, plugins_api,
 * themes_api, translations_api, get_core_checksums) answer a WP_Error on the
 * https request with a PHP warning ("could not establish a secure
 * connection to WordPress.org"). WordPress debug-log checks (the E2E
 * toolkit's, a plugin's own) then fail on a warning that says nothing about
 * the plugin under test.
 *
 * What: for exactly those endpoints on api.wordpress.org, a request answers
 * "503 Service Unavailable" (no body) without leaving the job. Core treats
 * a non-200 answer the way it treats WordPress.org being down: no update
 * data, no warning. That is the one difference a plugin under test can see,
 * and only for those URLs: every other request still meets
 * WP_HTTP_BLOCK_EXTERNAL as before.
 *
 * What it deliberately leaves alone (so plugins see a normal site):
 *   - the update hooks, cron events and update transients: removing the
 *     hooks wouldn't cover core's direct calls (update-core.php, Site
 *     Health's info tab, plugin-install.php), and faking transients would
 *     hand plugins invented update data;
 *   - WP-Cron itself (no DISABLE_WP_CRON): plugins under test schedule
 *     their own events (Ninja Forms' Action Scheduler, for one);
 *   - an earlier pre_http_request filter: a plugin's or a test's own
 *     short-circuit runs first and wins (this one is last and only acts
 *     when nothing answered yet).
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Whether a URL is one of WordPress.org's update or info API endpoints that
 * core warns about when they can't be reached.
 *
 * @param string $url The request URL.
 * @return bool
 */
function sdrr_offline_wporg_is_api( $url ) {
	$parts = wp_parse_url( $url );
	if ( ! is_array( $parts ) || ! isset( $parts['host'], $parts['scheme'] ) ) {
		return false;
	}
	if ( 'api.wordpress.org' !== strtolower( $parts['host'] ) || ! in_array( strtolower( $parts['scheme'] ), array( 'http', 'https' ), true ) ) {
		return false;
	}
	// Exact path segments only: /plugins/info-x/ or /core/version-checker/ don't match.
	$path = isset( $parts['path'] ) ? $parts['path'] : '';
	return 1 === preg_match( '#^/(core/version-check|core/checksums|plugins/update-check|themes/update-check|plugins/info|themes/info|translations/[a-z]+)/#', $path );
}

/**
 * pre_http_request, last: a 503 for those endpoints, nothing for the rest.
 *
 * @param false|array|WP_Error $response A response from an earlier filter, or false.
 * @param array                $args     The request arguments.
 * @param string               $url      The request URL.
 * @return false|array|WP_Error
 */
function sdrr_offline_wporg_pre_http_request( $response, $args, $url ) {
	if ( false !== $response || ! is_string( $url ) || ! sdrr_offline_wporg_is_api( $url ) ) {
		return $response;
	}
	return array(
		'headers'  => array(),
		'body'     => '',
		'response' => array(
			'code'    => 503,
			'message' => 'Service Unavailable',
		),
		'cookies'  => array(),
		'filename' => null,
	);
}

add_filter( 'pre_http_request', 'sdrr_offline_wporg_pre_http_request', PHP_INT_MAX, 3 );
