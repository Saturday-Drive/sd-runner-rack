<?php
/**
 * What a plugin's integration suite needs from the wp flavor, checked for
 * real: WordPress loads at the version asked for, the plugin hooks in, the
 * database takes writes (rolled back per test by WP_UnitTestCase), uploads
 * land in the writable core copy, and the server is the job's own MariaDB
 * on a socket.
 */
class SdrrSmokeTest extends WP_UnitTestCase {

	public function test_wordpress_is_the_version_set_up() {
		$this->assertSame( getenv( 'WP_VERSION' ), get_bloginfo( 'version' ) );
	}

	public function test_the_plugin_is_loaded() {
		$this->assertSame( 42, sdrr_smoke_answer() );
		$this->assertTrue( post_type_exists( 'sdrr_smoke' ) );
	}

	public function test_the_preinstalled_site() {
		$this->assertSame( 'http://example.org', get_option( 'siteurl' ) );
		$this->assertSame( 'Test Blog', get_option( 'blogname' ) );
		$this->assertInstanceOf( 'WP_User', get_user_by( 'login', 'admin' ) );
	}

	public function test_database_writes_and_reads() {
		$id = self::factory()->post->create( array( 'post_type' => 'sdrr_smoke', 'post_title' => 'hello rack' ) );
		$this->assertSame( 'hello rack', get_post( $id )->post_title );
		update_option( 'sdrr_smoke_option', array( 'a' => 1 ) );
		$this->assertSame( array( 'a' => 1 ), get_option( 'sdrr_smoke_option' ) );
	}

	public function test_uploads_are_writable() {
		$upload = wp_upload_bits( 'sdrr-smoke.txt', null, 'smoke' );
		$this->assertFalse( $upload['error'] );
		$this->assertFileExists( $upload['file'] );
		$this->assertStringStartsWith( getenv( 'WP_CORE_DIR' ), $upload['file'] );
	}

	public function test_the_server_is_mariadb_on_the_job_socket() {
		global $wpdb;
		$this->assertStringContainsString( 'MariaDB', $wpdb->get_var( 'SELECT VERSION()' ) );
		$this->assertSame( '1', $wpdb->get_var( 'SELECT @@skip_networking' ) );
		$this->assertSame( getenv( 'SDRR_WP_DB_SOCKET' ), $wpdb->get_var( 'SELECT @@socket' ) );
	}
}
