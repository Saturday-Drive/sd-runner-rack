<?php
/**
 * Plugin Name: NF E2E Data Generator
 * Plugin URI: https://github.com/Saturday-Drive/nf-e2e-testing-toolkit
 * Description: Lightweight version of the Failure Reproduction Plugin for E2E testing. Config files are downloaded from nf-e2e-test-data repository.
 * Version: 1.0.0
 * Author: Saturday Drive
 * Author URI: https://ninjaforms.com/
 * Text Domain: nf-e2e-data-generator
 * License: GPL-2.0-or-later
 */

if (!defined('ABSPATH')) {
    exit;
}

// Bootstrap on plugins_loaded for HTTP listener (requires Ninja Forms)
add_action('plugins_loaded', 'nf_e2e_bootstrap', 0);

function nf_e2e_bootstrap() {
    if (version_compare(PHP_VERSION, '7.1.0', '>=')) {
        if (class_exists('Ninja_Forms')) {
            nf_e2e_init_plugin();
        }
    }
}

function nf_e2e_init_plugin() {
    // HTTP listener for browser-based commands (like original FRP)
    add_action('init', 'nf_e2e_http_init');
}

// ============================================
// HTTP LISTENER (same as original FRP)
// ============================================

function nf_e2e_http_init() {
    $command = filter_input(INPUT_GET, 'nf_e2e_command');
    $collection_id = filter_input(INPUT_GET, 'collection_id');
    $test_id = filter_input(INPUT_GET, 'test_id');

    if (empty($command)) {
        return;
    }

    if ('list' === $command) {
        nf_e2e_screen_dump_available_tests();
        return;
    }

    if ('upload' === $command && !empty($collection_id) && !empty($test_id)) {
        nf_e2e_construct_form_and_submissions($collection_id, $test_id);
        return;
    }
}

// ============================================
// CORE FUNCTIONS (from original bootstrap.php)
// ============================================

/**
 * Construct the form and submissions based on collection and test ID
 */
function nf_e2e_construct_form_and_submissions(string $collectionId, string $testId) {
    $configFileSelector = nf_e2e_make_config_file_selector();
    $fileLoader = new NF_E2E_FileLoader();

    $formFilename = $configFileSelector->getFormFilename($collectionId, $testId);
    $configuredForm = $fileLoader->getContents($formFilename);

    $formId = Ninja_Forms()->form()->import_form($configuredForm, true);

    $submissionsFilename = $configFileSelector->getSubmissionsFilename($collectionId, $testId);

    if (!empty($submissionsFilename)) {
        $configuredSubmissions = $fileLoader->getContents($submissionsFilename);
        $configuredSubmissionsArray = json_decode($configuredSubmissions, true);

        $fileUploadsFilename = $configFileSelector->getFileUploadsFilename($collectionId, $testId);
        $configuredFileUploadsArray = [];

        if (!empty($fileUploadsFilename)) {
            $configuredFileUploads = $fileLoader->getContents($fileUploadsFilename);
            $configuredFileUploadsArray = json_decode($configuredFileUploads, true);
        }

        $fieldKeyLookupArray = nf_e2e_get_field_key_lookup($formId);

        $seqNum = 1;

        foreach ($configuredSubmissionsArray as $configuredSubmission) {
            $metaKeyValueArray = [];
            foreach ($configuredSubmission as $fieldKey => $submissionValue) {
                $metaKey = isset($fieldKeyLookupArray[$fieldKey]) ? '_field_' . $fieldKeyLookupArray[$fieldKey] : $fieldKey;
                $metaKeyValueArray[$metaKey] = $submissionValue;
            }

            $submissionId = nf_e2e_create_submission($formId, $seqNum, $metaKeyValueArray);

            $fileUpload = array_shift($configuredFileUploadsArray);
            if (!is_null($fileUpload)) {
                $fileUpload['sub_id'] = $submissionId;
                $fileUpload['attachment_id'] = $submissionId - 1;
                nf_e2e_create_file_upload($fileUpload, $formId);
            }

            $seqNum++;
        }
    }

    nf_e2e_create_page($testId, $formId);
    nf_e2e_generate_data_by_collection($collectionId, $testId);

    return $formId;
}

/**
 * Output a list of available tests on the screen
 */
function nf_e2e_screen_dump_available_tests() {
    $configFileSelector = nf_e2e_make_config_file_selector();
    $collections = $configFileSelector->getCollections();

    $html = '';
    foreach ($collections as $collection) {
        $html .= '<h2>Tests for: ' . $collection['label'] . '</h2><br />';

        $tests = $configFileSelector->getTests($collection['id']);
        foreach ($tests as $test) {
            $url = site_url() . '?nf_e2e_command=upload&collection_id=' . $collection['id'] . '&test_id=' . $test['id'];
            $html .= '<p>' . $test['label'] . ' : ' . $collection['id'] . '/' . $test['id'] . ' -> <em><a href="' . $url . '">Build This Test</a></em></p><br />';
        }
    }

    echo $html;
}

/**
 * Construct the form by precise Test Id (folder-based)
 */
function nf_e2e_construct_form(string $collectionId, string $filename) {
    $configFolderSelector = nf_e2e_make_config_folder_selector();
    $fileLoader = new NF_E2E_FileLoader();

    $configuredForm = $fileLoader->getContents($filename, $collectionId, 'forms');

    $formId = Ninja_Forms()->form()->import_form($configuredForm, true);

    if (!empty($formId) && !empty($configFolderSelector->getSubmission($collectionId, $filename))) {
        nf_e2e_construct_submissions($collectionId, $filename, $formId);
    }

    return $formId;
}

/**
 * Construct the submissions by precise testId
 */
function nf_e2e_construct_submissions(string $collectionId, string $filename, string $formId) {
    if (empty($formId)) {
        return;
    }

    $fileLoader = new NF_E2E_FileLoader();

    $configuredSubmissions = $fileLoader->getContents($filename, $collectionId, 'submissions');
    $configuredSubmissionsArray = json_decode($configuredSubmissions, true);

    $configuredFileUploads = $fileLoader->getContents($filename, $collectionId, 'uploads');
    $configuredFileUploadsArray = json_decode($configuredFileUploads, true);

    $fieldKeyLookupArray = nf_e2e_get_field_key_lookup($formId);

    $seqNum = 1;

    foreach ($configuredSubmissionsArray as $configuredSubmission) {
        $metaKeyValueArray = [];
        foreach ($configuredSubmission as $fieldKey => $submissionValue) {
            $metaKey = isset($fieldKeyLookupArray[$fieldKey]) ? '_field_' . $fieldKeyLookupArray[$fieldKey] : $fieldKey;
            $metaKeyValueArray[$metaKey] = $submissionValue;
        }

        $submissionId = nf_e2e_create_submission($formId, $seqNum, $metaKeyValueArray);

        if (!empty($submissionId) && !empty($configuredFileUploadsArray)) {
            $fileUpload = array_shift($configuredFileUploadsArray);
            if (!is_null($fileUpload)) {
                $fileUpload['sub_id'] = $submissionId;
                $fileUpload['attachment_id'] = $submissionId - 1;
                nf_e2e_create_file_upload($fileUpload, $formId);
            }
        }

        $seqNum++;
    }
}

/**
 * Create a page for each Form created
 */
function nf_e2e_create_page($fileName, $formID) {
    $fileName = strpos($fileName, ".") ? substr($fileName, 0, strpos($fileName, ".")) : $fileName;

    wp_insert_post([
        'post_title'   => wp_strip_all_tags($fileName),
        'post_content' => '[ninja_form id=' . $formID . ']',
        'post_status'  => 'publish',
        'post_type'    => 'page'
    ]);
}

/**
 * Generate additional data based on collection
 */
function nf_e2e_generate_data_by_collection($collectionID, $testId = null) {
    switch ($collectionID) {
        case "post-creation":
            wp_insert_term("Thing1, Thing2, Thing3", "category");
            break;
    }
}

/**
 * Insert media files for a collection
 */
function nf_e2e_insert_medias($collectionID) {
    $upload_dir = wp_upload_dir();
    $path = plugin_dir_path(__FILE__) . "src/Config/" . $collectionID . "/medias";

    if (is_dir($path)) {
        $medias = new DirectoryIterator($path);
        foreach ($medias as $fileinfo) {
            if (!$fileinfo->isDot()) {
                $currentFile = $path . "/" . $fileinfo->getFilename();
                $pathFile = $upload_dir["path"] . "/" . $fileinfo->getFilename();
                $basePathFile = $upload_dir["basedir"] . "/" . $fileinfo->getFilename();
                $storeFile = $upload_dir["url"] . "/" . $fileinfo->getFilename();
                $baseStoreFile = $upload_dir["baseurl"] . "/" . $fileinfo->getFilename();

                copy($currentFile, $pathFile);
                copy($currentFile, $basePathFile);

                wp_insert_attachment(['guid' => $storeFile], $storeFile);
                wp_insert_attachment(['guid' => $baseStoreFile], $baseStoreFile);
            }
        }
    }
}

// ============================================
// HELPER FUNCTIONS
// ============================================

function nf_e2e_get_field_key_lookup($formId) {
    $lookup = [];
    $fields = Ninja_Forms()->form($formId)->get_fields();

    foreach ($fields as $id => $field) {
        $lookup[$field->get_setting('key')] = $id;
    }

    return $lookup;
}

function nf_e2e_create_submission($formId, $seqNum, $submissionData) {
    $postId = wp_insert_post([
        'post_status' => 'publish',
        'post_type'   => 'nf_sub'
    ]);

    if (is_wp_error($postId) || empty($postId)) {
        return 0;
    }

    update_post_meta($postId, '_form_id', $formId);
    update_post_meta($postId, '_seq_num', $seqNum);

    foreach ($submissionData as $metaKey => $metaValue) {
        update_post_meta($postId, $metaKey, $metaValue);
    }

    return $postId;
}

function nf_e2e_create_file_upload($fileUpload, $formId) {
    global $wpdb;

    $serialized = serialize($fileUpload);
    $table = "{$wpdb->prefix}ninja_forms_uploads";

    if ($wpdb->get_var($wpdb->prepare("SHOW TABLES LIKE %s", $table)) !== $table) {
        $charset_collate = $wpdb->get_charset_collate();
        $query = "CREATE TABLE {$table} (
            id int(11) NOT NULL AUTO_INCREMENT,
            user_id int(11) DEFAULT NULL,
            form_id int(11) NOT NULL,
            field_id int(11) NOT NULL,
            data longtext CHARACTER SET utf8 NOT NULL,
            date_updated timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id)
        ) {$charset_collate};";

        $wpdb->query($query);
    }

    $prepared = $wpdb->prepare(
        "INSERT INTO `{$table}` (`id`, `user_id`, `form_id`, `field_id`, `data`, `date_updated`)
         VALUES (NULL, '1', '%d', '477', '%s', '2022-03-14 16:21:54');",
        [$formId, $serialized]
    );

    $wpdb->query($prepared);
}

// ============================================
// CONFIG SELECTOR FACTORIES
// ============================================

function nf_e2e_make_config_file_selector() {
    $selector = new NF_E2E_ConfigFileSelector();
    $fileLoader = new NF_E2E_FileLoader();

    $testCollections = [
        'ninja-forms/ninja-forms-collection',
        'pdf-submissions/pdf-submissions-collection',
        'stripe/stripe-collection',
        'paypal-express/paypal-express-collection',
        'uploads/uploads-collection'
    ];

    foreach ($testCollections as $testCollection) {
        $contents = $fileLoader->getContents($testCollection);
        if (!empty($contents)) {
            $selector->addTestCollection(json_decode($contents, true));
        }
    }

    return $selector;
}

function nf_e2e_make_config_folder_selector() {
    $selector = new NF_E2E_ConfigFolderSelector();
    $fileLoader = new NF_E2E_FileLoader();

    $lookFolder = $fileLoader->getRootDirectory() . '*';
    $collections = glob($lookFolder, GLOB_ONLYDIR);

    $selector->setAggregatedCollections($collections);
    $selector->setForms();
    $selector->setSubmissions();

    return $selector;
}

// ============================================
// INLINED HANDLER CLASSES
// ============================================

class NF_E2E_FileLoader {
    protected $rootDirectory;

    public function getContents(string $filename, string $collectionId = null, string $type = null): string {
        if (!isset($this->rootDirectory)) {
            $this->setDefaultDirectory();
        }

        $return = '';

        if ($collectionId && $type) {
            $completeFilename = $this->rootDirectory . $collectionId . "/" . $type . "/" . $filename;
        } else {
            $completeFilename = $this->rootDirectory . $filename . '.json';
        }

        if (file_exists($completeFilename)) {
            $return = file_get_contents($completeFilename);
        }

        return $return;
    }

    protected function setDefaultDirectory(): void {
        $this->rootDirectory = plugin_dir_path(__FILE__) . 'src/Config/';
    }

    public function setRootDirectory(string $rootDirectory): self {
        $this->rootDirectory = $rootDirectory;
        return $this;
    }

    public function getRootDirectory(): string {
        if (!isset($this->rootDirectory)) {
            $this->setDefaultDirectory();
        }
        return $this->rootDirectory;
    }
}

class NF_E2E_ConfigFileSelector {
    protected $aggregatedCollections = [];

    public function addTestCollection(array $testCollection): self {
        if (isset($testCollection['id'])) {
            $this->aggregatedCollections[$testCollection['id']] = $testCollection;
        }
        return $this;
    }

    public function getCollections(): array {
        $return = [];
        foreach ($this->aggregatedCollections as $collection) {
            if (isset($collection['id']) && isset($collection['label'])) {
                $return[] = [
                    'id'    => $collection['id'],
                    'label' => $collection['label']
                ];
            }
        }
        return $return;
    }

    public function getTests(string $collectionId): array {
        $return = [];
        if (isset($this->aggregatedCollections[$collectionId]['tests'])) {
            foreach ($this->aggregatedCollections[$collectionId]['tests'] as $testKey => $testConfig) {
                if (!isset($testConfig['label'])) {
                    continue;
                }
                $return[] = [
                    'id'    => $testKey,
                    'label' => $testConfig['label']
                ];
            }
        }
        return $return;
    }

    public function getFormFilename(string $collectionId, string $testId): string {
        $return = '';
        if (isset($this->aggregatedCollections[$collectionId]['tests'][$testId]['form-import-filename'])) {
            $filename = $this->aggregatedCollections[$collectionId]['tests'][$testId]['form-import-filename'];
            $return = $collectionId . '/forms//' . $filename;
        }
        return $return;
    }

    public function getSubmissionsFilename(string $collectionId, string $testId): string {
        $return = '';
        if (isset($this->aggregatedCollections[$collectionId]['tests'][$testId]['submissions-import-filename']) &&
            '' !== $this->aggregatedCollections[$collectionId]['tests'][$testId]['submissions-import-filename']) {
            $filename = $this->aggregatedCollections[$collectionId]['tests'][$testId]['submissions-import-filename'];
            $return = $collectionId . '/submissions//' . $filename;
        }
        return $return;
    }

    public function getFileUploadsFilename(string $collectionId, string $testId): string {
        $return = '';
        if (isset($this->aggregatedCollections[$collectionId]['tests'][$testId]['file-uploads-filename']) &&
            '' !== $this->aggregatedCollections[$collectionId]['tests'][$testId]['file-uploads-filename']) {
            $filename = $this->aggregatedCollections[$collectionId]['tests'][$testId]['file-uploads-filename'];
            $return = $collectionId . '/uploads//' . $filename;
        }
        return $return;
    }
}

class NF_E2E_ConfigFolderSelector {
    protected $aggregatedCollections = [];

    public function setAggregatedCollections(array $collections): self {
        foreach ($collections as $collection) {
            $this->aggregatedCollections[basename($collection)] = [
                "id"   => basename($collection),
                "path" => $collection
            ];
        }
        return $this;
    }

    public function setForms(): self {
        if (!empty($this->aggregatedCollections) && is_array($this->aggregatedCollections)) {
            foreach ($this->aggregatedCollections as $collection) {
                $forms = glob($collection["path"] . '/forms/*');
                foreach ($forms as $formFilePath) {
                    $this->aggregatedCollections[$collection["id"]]["forms"][] = basename($formFilePath);
                }
            }
        }
        return $this;
    }

    public function setSubmissions(): self {
        if (!empty($this->aggregatedCollections) && is_array($this->aggregatedCollections)) {
            foreach ($this->aggregatedCollections as $collection) {
                $submissions = glob($collection["path"] . '/submissions/*');
                foreach ($submissions as $submissionsFilePath) {
                    $submissionsFile = basename($submissionsFilePath);
                    $this->aggregatedCollections[$collection["id"]]["submissions"][$submissionsFile] = [
                        "fileName" => $submissionsFile
                    ];
                }
            }
        }
        return $this;
    }

    public function getFormsByCollectionId(string $collectionId): array {
        $return = [];
        if (isset($this->aggregatedCollections[$collectionId]['forms']) &&
            is_array($this->aggregatedCollections[$collectionId]['forms'])) {
            $return = $this->aggregatedCollections[$collectionId]['forms'];
        }
        return $return;
    }

    public function getSubmissionsByCollectionId(string $collectionId): array {
        $return = [];
        if (isset($this->aggregatedCollections[$collectionId]['submissions']) &&
            is_array($this->aggregatedCollections[$collectionId]['submissions'])) {
            $return = $this->aggregatedCollections[$collectionId]['submissions'];
        }
        return $return;
    }

    public function getSubmission(string $collectionId, string $fileName): array {
        $return = [];
        if (isset($this->aggregatedCollections[$collectionId]['submissions'][$fileName]) &&
            is_array($this->aggregatedCollections[$collectionId]['submissions'][$fileName])) {
            $return = $this->aggregatedCollections[$collectionId]['submissions'][$fileName];
        }
        return $return;
    }
}

// ============================================
// WP-CLI COMMANDS (same as original FRP)
// ============================================

if (defined('WP_CLI') && WP_CLI) {

    class NF_E2E_CLI {

        /**
         * Generate a form for one precise test
         *
         * ## OPTIONS
         *
         * <collection_id>
         * : The collection ID
         *
         * <filename>
         * : The form filename
         *
         * [--type=<type>]
         * : Type of generation (json for collection-based)
         *
         * ## EXAMPLES
         *
         *     wp nf-e2e generate_data ninja-forms 1-admin-labels-not-displaying.json
         */
        public function generate_data($args, $options = []) {
            $collectionID = $args[0];
            $fileName = $args[1];

            if (empty($collectionID) || empty($fileName)) {
                WP_CLI::error("Missing parameter to create Form", false);
            } else {
                if (isset($options["type"]) && $options["type"] === "json") {
                    $formID = nf_e2e_construct_form_and_submissions($collectionID, $fileName);
                } else {
                    $formID = nf_e2e_construct_form($collectionID, $fileName);
                }

                nf_e2e_create_page($fileName, $formID);
            }
        }

        /**
         * Create all test data needed for a collection
         *
         * ## OPTIONS
         *
         * <collection_id>
         * : The collection ID (e.g., ninja-forms, stripe)
         *
         * ## EXAMPLES
         *
         *     wp nf-e2e generate ninja-forms
         */
        public function generate($args) {
            $collectionID = $args[0];

            if (empty($collectionID)) {
                WP_CLI::error("Missing collectionID parameter", true);
            }

            $config = nf_e2e_make_config_folder_selector();

            $forms = $config->getFormsByCollectionId($collectionID);

            if (empty($forms)) {
                WP_CLI::error("Collection ID not matching for forms", true);
            }

            $count = count($forms) + 2;
            $progress = \WP_CLI\Utils\make_progress_bar('Generating Data', $count);

            foreach ($forms as $formFilename) {
                WP_CLI::runcommand("nf-e2e generate_data " . $collectionID . " " . $formFilename, []);
                $progress->tick();
            }

            nf_e2e_insert_medias($collectionID);
            $progress->tick();

            nf_e2e_generate_data_by_collection($collectionID);
            $progress->tick();

            $progress->finish();

            WP_CLI::success('Tests data Generated!!!!');
        }

        /**
         * Create all test data using JSON collection file
         *
         * ## OPTIONS
         *
         * <test_id>
         * : The test ID matching the collection name
         *
         * ## EXAMPLES
         *
         *     wp nf-e2e generate_by_json ninja-forms
         */
        public function generate_by_json($args) {
            $testID = $args[0];

            $testCollection = file_get_contents(plugin_dir_path(__FILE__) . 'src/Config/' . $testID . '/' . $testID . '-collection.json', true);
            $tests = json_decode($testCollection);
            $testList = json_decode(json_encode($tests->tests), true);

            $count = count($testList) + 2;
            $progress = \WP_CLI\Utils\make_progress_bar('Generating Data', $count);

            foreach ($testList as $name => $test) {
                WP_CLI::runcommand("nf-e2e generate_data " . $testID . " " . $name . " --type='json'", []);
                $progress->tick();
            }

            nf_e2e_insert_medias($testID);
            $progress->tick();

            nf_e2e_generate_data_by_collection($testID);
            $progress->tick();

            $progress->finish();

            WP_CLI::success($count . ' Tests data Generated!!!!');
        }

        /**
         * Sync config files from nf-e2e-test-data repository
         *
         * Downloads test data configuration from the private Saturday-Drive/nf-e2e-test-data
         * repository. Requires authentication via GitHub token.
         *
         * ## OPTIONS
         *
         * [--force]
         * : Force re-download even if files exist
         *
         * [--token=<token>]
         * : GitHub personal access token for authentication (alternative to GITHUB_TOKEN env var)
         *
         * ## EXAMPLES
         *
         *     # Using environment variable (recommended for CI)
         *     export GITHUB_TOKEN=ghp_xxxx
         *     wp nf-e2e sync_config
         *
         *     # Using token option (for manual execution)
         *     wp nf-e2e sync_config --token=ghp_xxxx
         *
         *     # Force re-download
         *     wp nf-e2e sync_config --force
         */
        public function sync_config($args = [], $options = []) {
            $force = isset($options['force']);
            $config_dir = plugin_dir_path(__FILE__) . 'src/Config/';

            if (!$force && is_dir($config_dir) && count(glob($config_dir . '*')) > 0) {
                WP_CLI::log('Config directory already exists. Use --force to re-download.');
                return;
            }

            WP_CLI::log('Downloading config files from nf-e2e-test-data repository...');

            // Download as ZIP from GitHub
            $zip_url = 'https://github.com/Saturday-Drive/nf-e2e-test-data/archive/refs/heads/main.zip';
            $temp_zip = sys_get_temp_dir() . '/nf-e2e-test-data.zip';
            $temp_extract = sys_get_temp_dir() . '/nf-e2e-test-data-extract/';

            // Build request options - include auth token if available for private repo access
            $request_options = ['timeout' => 120];

            // Check for GitHub token: command option > environment variable
            $github_token = isset($options['token']) ? $options['token'] : getenv('GITHUB_TOKEN');
            if (!$github_token) {
                $github_token = getenv('GH_TOKEN'); // Alternative env var used by gh CLI
            }

            if ($github_token) {
                $request_options['headers'] = [
                    'Authorization' => 'token ' . $github_token,
                    'Accept' => 'application/vnd.github.v3+json',
                    'User-Agent' => 'nf-e2e-data-generator',
                ];
                WP_CLI::log('Using GitHub token for authentication...');
            } else {
                WP_CLI::warning('No GitHub token found - download may fail for private repositories.');
                WP_CLI::log('Tip: Set GITHUB_TOKEN environment variable or use --token=<your-token>');
            }

            // Download ZIP
            $response = wp_remote_get($zip_url, $request_options);

            if (is_wp_error($response)) {
                WP_CLI::error('Failed to download config files: ' . $response->get_error_message());
            }

            // Check HTTP status code
            $status_code = wp_remote_retrieve_response_code($response);
            if ($status_code !== 200) {
                if ($status_code === 404) {
                    WP_CLI::error('Repository not found (HTTP 404). This is a private repository - please provide a valid GitHub token with repo access.');
                } elseif ($status_code === 401 || $status_code === 403) {
                    WP_CLI::error('Authentication failed (HTTP ' . $status_code . '). Please check your GitHub token has access to Saturday-Drive/nf-e2e-test-data.');
                } else {
                    WP_CLI::error('Download failed with HTTP ' . $status_code . ': ' . wp_remote_retrieve_response_message($response));
                }
            }

            file_put_contents($temp_zip, wp_remote_retrieve_body($response));

            // Extract ZIP
            $zip = new ZipArchive();
            if ($zip->open($temp_zip) === TRUE) {
                $zip->extractTo($temp_extract);
                $zip->close();
            } else {
                WP_CLI::error('Failed to extract config files');
            }

            // Find extracted folder (usually nf-e2e-test-data-main)
            $extracted_folders = glob($temp_extract . 'nf-e2e-test-data-*', GLOB_ONLYDIR);
            if (empty($extracted_folders)) {
                WP_CLI::error('Could not find extracted config folder');
            }

            $source_dir = $extracted_folders[0] . '/';

            // Create config directory
            if (!is_dir($config_dir)) {
                wp_mkdir_p($config_dir);
            }

            // Copy contents
            $this->copy_directory($source_dir, $config_dir);

            // Cleanup
            unlink($temp_zip);
            $this->delete_directory($temp_extract);

            WP_CLI::success('Config files synced successfully!');
        }

        private function copy_directory($src, $dst) {
            $dir = opendir($src);
            @mkdir($dst);
            while (($file = readdir($dir)) !== false) {
                if ($file != '.' && $file != '..') {
                    if (is_dir($src . '/' . $file)) {
                        $this->copy_directory($src . '/' . $file, $dst . '/' . $file);
                    } else {
                        copy($src . '/' . $file, $dst . '/' . $file);
                    }
                }
            }
            closedir($dir);
        }

        private function delete_directory($dir) {
            if (!is_dir($dir)) return;
            $files = array_diff(scandir($dir), ['.', '..']);
            foreach ($files as $file) {
                $path = $dir . '/' . $file;
                is_dir($path) ? $this->delete_directory($path) : unlink($path);
            }
            rmdir($dir);
        }
    }

    // Register the WP-CLI command
    WP_CLI::add_command('nf-e2e', 'NF_E2E_CLI');
}
