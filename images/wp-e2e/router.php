<?php
/**
 * Router for PHP's built-in web server serving a WordPress for E2E tests in
 * the wp-e2e flavor (wp-e2e-setup starts it:
 * `php -S 127.0.0.1:<port> -t <core> /opt/wp-e2e/router.php`).
 *
 * An existing file or directory under the document root is left to the
 * server itself (returning false: it serves static files as-is and runs .php
 * files); every other path goes to WordPress's front controller, which is
 * what pretty permalinks and the REST API (/wp-json/...) need, as Apache's
 * .htaccess rule does for WordPress. Path traversal is the server's job: it
 * resolves the request against the document root before calling this.
 */

$path = parse_url( $_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH );
if ( ! is_string( $path ) || '' === $path ) {
	$path = '/';
}
$root = rtrim( $_SERVER['DOCUMENT_ROOT'], '/' );

// Belt and braces: no `..` segment ever reaches the file check below.
if ( preg_match( '#(^|/)\.\.(/|$)#', $path ) ) {
	http_response_code( 400 );
	return true;
}

if ( '/' !== $path && file_exists( $root . $path ) ) {
	return false;
}

$_SERVER['SCRIPT_NAME']     = '/index.php';
$_SERVER['SCRIPT_FILENAME'] = $root . '/index.php';
$_SERVER['PHP_SELF']        = '/index.php';
chdir( $root );
require $root . '/index.php';
