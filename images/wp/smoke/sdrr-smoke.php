<?php
/**
 * Plugin Name: sdrr wp flavor smoke test
 * Description: A tiny plugin for images/test-wp-smoke.sh: proves a WP_UnitTestCase suite runs in the wp image flavor against its baked database. Never installed anywhere.
 * Version: 0.0.0
 * License: GPL-2.0-or-later
 */

defined( 'ABSPATH' ) || exit;

/** A value the tests read back through the plugin. */
function sdrr_smoke_answer() {
	return 42;
}

/** A custom post type, so the tests exercise WordPress hooks and the database. */
add_action(
	'init',
	static function () {
		register_post_type( 'sdrr_smoke', array( 'public' => false, 'label' => 'Smoke' ) );
	}
);
