<?php
// Run by the fixture spec with a wp-env style RELATIVE path
// (wp-content/plugins/<slug>/cypress/seed.php): it resolves only when the
// wp-cli prefix runs wp from the WordPress root, as rack-e2e.yml's does.
$id = wp_insert_post( array(
	'post_type'    => 'page',
	'post_status'  => 'publish',
	'post_name'    => 'sdrr-fixture',
	'post_title'   => 'sdrr fixture',
	'post_content' => '[sdrr_fixture]',
) );
echo 'seeded page ' . $id . PHP_EOL;
