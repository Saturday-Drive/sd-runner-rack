<?php
/**
 * PHPUnit bootstrap for the smoke plugin, the usual WordPress plugin shape:
 * WP_TESTS_DIR comes from `wp-test-setup` (the image's test library), the
 * PHPUnit Polyfills path from images/test-wp-smoke.sh.
 */

$sdrr_tests_dir = getenv( 'WP_TESTS_DIR' );
if ( ! $sdrr_tests_dir || ! file_exists( $sdrr_tests_dir . '/includes/functions.php' ) ) {
	fwrite( STDERR, "WP_TESTS_DIR isn't set to a test library: run wp-test-setup first\n" );
	exit( 1 );
}
define( 'WP_TESTS_PHPUNIT_POLYFILLS_PATH', getenv( 'SDRR_POLYFILLS' ) );

require_once $sdrr_tests_dir . '/includes/functions.php';

tests_add_filter(
	'muplugins_loaded',
	static function () {
		require dirname( __DIR__ ) . '/sdrr-smoke.php';
	}
);

require $sdrr_tests_dir . '/includes/bootstrap.php';
