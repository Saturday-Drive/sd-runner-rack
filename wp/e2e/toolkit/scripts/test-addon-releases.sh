#!/bin/bash

# Run E2E tests for addon releases

set -euo pipefail

# Get the directory of this script
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"

# Source common functions
source "${SCRIPT_DIR}/common-functions.sh"

# Load environment state if available
if [ -f "${WORKSPACE}/.e2e-env-state" ]; then
    source "${WORKSPACE}/.e2e-env-state"
fi

# Function to run tests for a single addon
run_addon_tests() {
    local addon_name="$1"
    
    echo "" | tee -a "$RESULTS_FILE"
    echo "----------------------------------------" | tee -a "$RESULTS_FILE"
    echo "Testing: $addon_name" | tee -a "$RESULTS_FILE"
    echo "----------------------------------------" | tee -a "$RESULTS_FILE"
    
    local addon_start_time=$(date +%s)
    
    # Step 1: Clone repository to check for cypress tests first
    echo "📂 Step 1: Checking repository for cypress tests..." | tee -a "$RESULTS_FILE"
    if ! clone_cypress_tests "$addon_name"; then
        echo "⚠️  Could not clone repository for: $addon_name (may be private or doesn't exist)" | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$addon_name")
        return 0
    fi
    
    # Check if we have meaningful tests before proceeding
    local cypress_path="${CYPRESS_TESTS_DIR}/${addon_name}"
    cd "$cypress_path"
    
    # Check for cypress directory
    if [ ! -d "cypress" ]; then
        echo "⚠️  No cypress directory found in cloned repository, skipping $addon_name..." | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$addon_name")
        cd "$WORKSPACE"
        return 0
    fi
    
    # Check for cypress test files
    local test_files=$(find cypress -name "*.test.js" -o -name "*.spec.js" 2>/dev/null || true)
    if [ -z "$test_files" ]; then
        echo "⚠️  No test files found in cypress directory, skipping $addon_name..." | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$addon_name")
        cd "$WORKSPACE"
        return 0
    fi
    
    # Check if there are test files beyond just 00-before-test.test.js
    local meaningful_tests=$(echo "$test_files" | grep -v "00-before-test.test.js" || true)
    if [ -z "$meaningful_tests" ]; then
        echo "⚠️  Only found 00-before-test.test.js, no actual tests to run, skipping $addon_name..." | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$addon_name")
        cd "$WORKSPACE"
        return 0
    fi
    
    # Count the actual test files
    local test_count=$(echo "$meaningful_tests" | wc -l)
    echo "✅ Found $test_count test file(s) for $addon_name" | tee -a "$RESULTS_FILE"
    
    # Step 2: Download the release ZIP (this is what users install)
    echo "📥 Step 2: Downloading release ZIP for production plugin..." | tee -a "$RESULTS_FILE"
    if ! download_release "$addon_name"; then
        echo "❌ Failed to download release for: $addon_name" | tee -a "$RESULTS_FILE"
        FAILED_ADDONS+=("$addon_name")
        return 1
    fi
    
    # Step 3: Install the plugin from release ZIP
    local release_zip="${RELEASES_DIR}/${addon_name}/$(basename "$LAST_DOWNLOADED_ZIP_PATH")"
    echo "📦 Step 3: Installing plugin from release ZIP..." | tee -a "$RESULTS_FILE"
    
    # Install plugin using wp-env
    cd "$WP_ENV_DIR"
    if ! wp-env run cli wp plugin install "/var/www/html/wp-content/plugins/addon-releases/${addon_name}/$(basename "$LAST_DOWNLOADED_ZIP_PATH")" --force &>/dev/null; then
        echo "❌ Failed to install plugin from release" | tee -a "$RESULTS_FILE"
        FAILED_ADDONS+=("$addon_name")
        return 1
    fi
    
    # Go back to cypress path for running tests
    cd "$cypress_path"
    
    # Install dependencies if package.json exists
    if [ -f "package.json" ]; then
        if [ -d "node_modules" ] && [ -f "yarn.lock" ]; then
            echo "✅ Node modules exist for cypress tests, skipping install" | tee -a "$RESULTS_FILE"
        else
            echo "📦 Installing dependencies..." | tee -a "$RESULTS_FILE"
            yarn install
        fi
        
        # Check if build script exists
        if grep -q '"build"' package.json; then
            echo "🔨 Running yarn build..." | tee -a "$RESULTS_FILE"
            yarn build
        fi
    fi
    
    # Extract plugin slug from addon name
    local plugin_slug="${addon_name}"
    
    # Use override if provided and we're testing the specific addon
    if [ -n "$PLUGIN_SLUG_OVERRIDE" ] && [ "$addon_name" = "$SPECIFIC_ADDON" ]; then
        plugin_slug="$PLUGIN_SLUG_OVERRIDE"
        echo "Using plugin slug override: $plugin_slug" | tee -a "$RESULTS_FILE"
    fi
    
    # Copy cypress configuration files
    echo "📋 Setting up Cypress configuration..." | tee -a "$RESULTS_FILE"
    
    # Check if addon has its own cypress config, if not use our template
    if [ ! -f "${cypress_path}/cypress.config.js" ] && [ ! -f "${cypress_path}/cypress.config.ts" ]; then
        echo "📝 Copying cypress config template and updating with addon data..." | tee -a "$RESULTS_FILE"
        cp "${SCRIPT_DIR}/../config/cypress/cypress.config.js" "${cypress_path}/cypress.config.js"
        
        # Update the cypress config with the addon-specific plugin slug
        if [ -f "${cypress_path}/cypress.config.js" ]; then
            # Use sed to update the pluginSlug in the config file
            sed -i "s/pluginSlug: ''/pluginSlug: '${plugin_slug}'/" "${cypress_path}/cypress.config.js"
            sed -i "s/currentRepo: ''/currentRepo: '${GITHUB_ORG}\/${addon_name}'/" "${cypress_path}/cypress.config.js"
        fi
    fi
    
    # Copy support files but don't overwrite existing ones
    rsync -rc --ignore-existing "${SCRIPT_DIR}/../config/cypress/in-cypress/" "${cypress_path}/cypress/"
    
    # Set up .wp-env.json if it doesn't exist
    if [ ! -f "${cypress_path}/.wp-env.json" ]; then
        echo "📝 Creating .wp-env.json for addon tests..." | tee -a "$RESULTS_FILE"
        cat > "${cypress_path}/.wp-env.json" << EOF
{
  "core": "${WP_VERSION:-WordPress/WordPress}",
  "plugins": [
    "${WP_ENV_DIR}",
    "/var/www/html/wp-content/plugins/addon-releases/${addon_name}",
    "/var/www/html/wp-content/plugins/Failure-Reproduction-Plugin"
  ],
  "phpVersion": "${PHP_VERSION:-8.2}",
  "config": {
    "WP_DEBUG": true,
    "WP_DEBUG_LOG": true,
    "WP_DEBUG_DISPLAY": false
  }
}
EOF
    fi
    
    # Set environment variables for Cypress
    export CYPRESS_pluginSlug="${plugin_slug}"
    export CYPRESS_currentRepo="${GITHUB_ORG}/${addon_name}"
    export CYPRESS_absolutePath="/var/www/html/wp-content/plugins/"
    export CYPRESS_GITHUB_TOKEN="${PAT:-}"
    
    # Activate current add-on in the global wp-env
    echo "🔌 Activating $addon_name..." | tee -a "$RESULTS_FILE"
    cd "$WP_ENV_DIR"
    
    # First check if the plugin is installed
    if ! wp-env run cli wp plugin is-installed "${addon_name}" &>/dev/null; then
        echo "⚠️  Plugin ${addon_name} not found with expected slug, checking alternative slugs..." | tee -a "$RESULTS_FILE"
        
        # Try to find the plugin with a different slug
        local installed_plugins=$(wp-env run cli wp plugin list --field=name 2>/dev/null || true)
        local found_plugin=""
        
        # Check for common slug variations
        for variation in "${addon_name}" "${addon_name#ninja-forms-}" "nf-${addon_name#ninja-forms-}"; do
            if echo "$installed_plugins" | grep -q "^${variation}$"; then
                found_plugin="$variation"
                echo "✅ Found plugin with slug: $found_plugin" | tee -a "$RESULTS_FILE"
                break
            fi
        done
        
        if [ -z "$found_plugin" ]; then
            echo "❌ Could not find ${addon_name} with any known slug variation" | tee -a "$RESULTS_FILE"
            echo "📋 Installed plugins:" | tee -a "$RESULTS_FILE"
            wp-env run cli wp plugin list | tee -a "$RESULTS_FILE"
            FAILED_ADDONS+=("$addon_name")
            return 1
        fi
        
        # Use the found plugin slug
        addon_name="$found_plugin"
    fi
    
    # Activate the plugin (it should be installed with its proper slug)
    if ! wp-env run cli wp plugin activate "${addon_name}" 2>&1 | tee -a "$RESULTS_FILE"; then
        echo "❌ Failed to activate ${addon_name}" | tee -a "$RESULTS_FILE"
        
        # Try to get more information about why activation failed
        echo "🔍 Checking plugin status..." | tee -a "$RESULTS_FILE"
        wp-env run cli wp plugin list --name="${addon_name}" --format=json 2>&1 | tee -a "$RESULTS_FILE"
        
        # Check if ninja-forms core is still active
        if ! wp-env run cli wp plugin is-active ninja-forms &>/dev/null; then
            echo "⚠️  Ninja Forms core is not active, attempting to reactivate..." | tee -a "$RESULTS_FILE"
            if wp-env run cli wp plugin activate ninja-forms &>/dev/null; then
                echo "✅ Reactivated Ninja Forms core, retrying ${addon_name} activation..." | tee -a "$RESULTS_FILE"
                if ! wp-env run cli wp plugin activate "${addon_name}" &>/dev/null; then
                    echo "❌ Still failed to activate ${addon_name} after reactivating core" | tee -a "$RESULTS_FILE"
                    FAILED_ADDONS+=("$addon_name")
                    return 1
                fi
            else
                echo "❌ Failed to reactivate Ninja Forms core" | tee -a "$RESULTS_FILE"
                FAILED_ADDONS+=("$addon_name")
                return 1
            fi
        else
            FAILED_ADDONS+=("$addon_name")
            return 1
        fi
    fi
    
    # Verify activation succeeded
    if ! wp-env run cli wp plugin is-active "${addon_name}" &>/dev/null; then
        echo "❌ ${addon_name} is not active after activation attempt" | tee -a "$RESULTS_FILE"
        FAILED_ADDONS+=("$addon_name")
        return 1
    fi
    
    echo "✅ ${addon_name} successfully activated" | tee -a "$RESULTS_FILE"
    
    # Verify the Failure Reproduction Plugin is still active
    echo "🔍 Verifying Failure Reproduction Plugin is active..." | tee -a "$RESULTS_FILE"
    if ! wp-env run cli wp plugin is-active "Failure-Reproduction-Plugin" &>/dev/null; then
        echo "❌ Failure Reproduction Plugin is not active" | tee -a "$RESULTS_FILE"
        FAILED_ADDONS+=("$addon_name")
        return 1
    fi
    
    # Verify wp nf-data command is available with more robust checks
    echo "🔍 Verifying wp nf-data command is available..." | tee -a "$RESULTS_FILE"
    if ! wp-env run cli wp nf-data --help &>/dev/null; then
        echo "❌ wp nf-data command is not available for $addon_name" | tee -a "$RESULTS_FILE"
        echo "🔍 Attempting to restore wp nf-data functionality..." | tee -a "$RESULTS_FILE"
        
        # First check if plugin exists and its status
        local plugin_status=$(wp-env run cli wp plugin get "Failure-Reproduction-Plugin" --field=status 2>/dev/null || echo "not-installed")
        echo "   Plugin status: $plugin_status" | tee -a "$RESULTS_FILE"
        
        if [ "$plugin_status" = "not-installed" ]; then
            echo "❌ Failure-Reproduction-Plugin is not installed!" | tee -a "$RESULTS_FILE"
            FAILED_ADDONS+=("$addon_name")
            return 1
        fi
        
        # Try multiple recovery methods
        local recovered=false
        
        # Method 1: Reactivate the plugin
        if [ "$plugin_status" != "active" ]; then
            echo "   Attempting to activate plugin..." | tee -a "$RESULTS_FILE"
            if wp-env run cli wp plugin activate "Failure-Reproduction-Plugin" &>/dev/null; then
                if wp-env run cli wp nf-data --help &>/dev/null; then
                    echo "✅ wp nf-data command restored after plugin activation" | tee -a "$RESULTS_FILE"
                    recovered=true
                fi
            fi
        fi
        
        # Method 2: Force WordPress to reload plugins
        if [ "$recovered" = false ]; then
            echo "   Forcing WordPress to reload plugins..." | tee -a "$RESULTS_FILE"
            wp-env run cli wp eval 'do_action("plugins_loaded");' &>/dev/null || true
            if wp-env run cli wp nf-data --help &>/dev/null; then
                echo "✅ wp nf-data command restored after forcing plugins_loaded" | tee -a "$RESULTS_FILE"
                recovered=true
            fi
        fi
        
        # Method 3: Full init reload
        if [ "$recovered" = false ]; then
            echo "   Forcing full WordPress init..." | tee -a "$RESULTS_FILE"
            wp-env run cli wp eval 'do_action("init");' &>/dev/null || true
            if wp-env run cli wp nf-data --help &>/dev/null; then
                echo "✅ wp nf-data command restored after forcing init" | tee -a "$RESULTS_FILE"
                recovered=true
            fi
        fi
        
        # Final check
        if [ "$recovered" = false ]; then
            echo "❌ wp nf-data command could not be restored" | tee -a "$RESULTS_FILE"
            echo "   Debugging info:" | tee -a "$RESULTS_FILE"
            wp-env run cli wp plugin list | grep -i "failure" | tee -a "$RESULTS_FILE"
            FAILED_ADDONS+=("$addon_name")
            return 1
        fi
    else
        echo "✅ wp nf-data command is available" | tee -a "$RESULTS_FILE"
    fi
    
    cd "$cypress_path"
    
    # Debug: Show what test files we found
    # Run Cypress tests
    echo "🧪 Running Cypress tests for $addon_name..." | tee -a "$RESULTS_FILE"
    
    if CYPRESS_CACHE_FOLDER="$HOME/.cache/Cypress" cypress run --browser "$BROWSER" --headless --config video=false,screenshotOnRunFailure=true; then
        echo "✅ Tests passed for $addon_name" | tee -a "$RESULTS_FILE"
        PASSED_ADDONS+=("$addon_name")
        local test_result=0
    else
        echo "❌ Tests failed for $addon_name" | tee -a "$RESULTS_FILE"
        FAILED_ADDONS+=("$addon_name")
        local test_result=1
    fi
    
    # Deactivate the add-on
    echo "🔌 Deactivating $addon_name..." | tee -a "$RESULTS_FILE"
    cd "$WP_ENV_DIR"
    if ! wp-env run cli wp plugin deactivate "${addon_name}" &>/dev/null; then
        echo "⚠️  Warning: Failed to deactivate ${addon_name}, continuing anyway" | tee -a "$RESULTS_FILE"
    fi
    
    # Ensure core plugins remain active for next test
    if ! wp-env run cli wp plugin is-active ninja-forms &>/dev/null; then
        echo "⚠️  Reactivating Ninja Forms core for next test..." | tee -a "$RESULTS_FILE"
        wp-env run cli wp plugin activate ninja-forms &>/dev/null || true
    fi
    
    if ! wp-env run cli wp plugin is-active "Failure-Reproduction-Plugin" &>/dev/null; then
        echo "⚠️  Reactivating Failure-Reproduction-Plugin for next test..." | tee -a "$RESULTS_FILE"
        wp-env run cli wp plugin activate "Failure-Reproduction-Plugin" &>/dev/null || true
    fi
    
    # Copy test artifacts
    copy_test_artifacts "$addon_name" "$cypress_path"
    
    # Log performance for this addon
    log_performance_metric "Test: $addon_name" "$addon_start_time"
    
    return $test_result
}

# Function to check if addon has a release
should_test_addon() {
    local addon_name="$1"
    
    # Check if addon has a release with proper ZIP file
    local api_url="https://api.github.com/repos/${GITHUB_ORG}/${addon_name}/releases/latest"
    local release_info
    
    if [ -n "$PAT" ]; then
        release_info=$(curl -s -H "Authorization: token $PAT" "$api_url")
    else
        release_info=$(curl -s "$api_url")
    fi
    
    # Check if we got a valid response
    local api_message=$(echo "$release_info" | jq -r '.message // empty')
    if [ -n "$api_message" ]; then
        echo "⚠️  GitHub API response for $addon_name: $api_message" | tee -a "$RESULTS_FILE"
        if [[ "$api_message" == "Not Found" ]]; then
            echo "   → No release found for $addon_name" | tee -a "$RESULTS_FILE"
        fi
        NO_TESTS_ADDONS+=("$addon_name")
        return 1
    fi
    
    # Check if response is valid JSON
    if ! echo "$release_info" | jq -e . >/dev/null 2>&1; then
        echo "❌ Invalid JSON response for $addon_name" | tee -a "$RESULTS_FILE"
        echo "Response: ${release_info:0:200}..." | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$addon_name")
        return 1
    fi
    
    # Check for rate limiting
    local rate_limit=$(echo "$release_info" | jq -r '.documentation_url // empty' 2>/dev/null)
    if [[ "$rate_limit" == *"rate-limiting"* ]]; then
        echo "⚠️  GitHub API rate limit hit for $addon_name" | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$addon_name")
        return 1
    fi
    
    # Check if release has a valid ZIP asset
    local asset_name=$(echo "$release_info" | jq -r '.assets[]? | select(.name | endswith(".zip")) | select(.name | contains("developer-documentation") | not) | .name' 2>/dev/null | head -1)
    
    if [ -z "$asset_name" ] || [ "$asset_name" == "null" ]; then
        echo "⚠️  No release ZIP found for $addon_name, skipping..." | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$addon_name")
        return 1
    fi
    
    # We'll check for cypress tests after cloning since the API check seems unreliable
    return 0
}

# Function to test all addons
test_all_addons() {
    # Get all ninja-forms-* repositories from GitHub
    readarray -t all_repos < <(get_github_repos)
    
    echo "Found ${#all_repos[@]} ninja-forms-* repositories" | tee -a "$RESULTS_FILE"
    echo "Checking which repositories have releases and cypress tests..." | tee -a "$RESULTS_FILE"
    
    # Debug info
    echo "🔍 Debug: ADD_ADDONS='$ADD_ADDONS'" | tee -a "$RESULTS_FILE"
    echo "🔍 Debug: SKIP_ADDONS='$SKIP_ADDONS'" | tee -a "$RESULTS_FILE"
    echo "🔍 Debug: SPECIFIC_ADDON='$SPECIFIC_ADDON'" | tee -a "$RESULTS_FILE"
    echo "🔍 Debug: TRIGGERING_REPO='$TRIGGERING_REPO'" | tee -a "$RESULTS_FILE"
    
    local failed_count=0
    local testable_addons=()
    
    # First pass: determine which addons are testable
    for repo_name in "${all_repos[@]}"; do
        # Skip if it's the triggering repo (already tested)
        if [ "$repo_name" = "$TRIGGERING_REPO" ]; then
            continue
        fi
        
        # Check if should skip
        if should_skip "$repo_name"; then
            echo "⏭️  Skipping $repo_name (filtered by skip/add list)" | tee -a "$RESULTS_FILE"
            SKIPPED_ADDONS+=("$repo_name")
            continue
        fi
        
        # Check if addon should be tested (has release)
        echo "🔍 Checking $repo_name for releases..." | tee -a "$RESULTS_FILE"
        if should_test_addon "$repo_name"; then
            echo "✅ $repo_name has a release, adding to test queue" | tee -a "$RESULTS_FILE"
            testable_addons+=("$repo_name")
        else
            echo "⚠️  $repo_name skipped (no release or no ZIP)" | tee -a "$RESULTS_FILE"
        fi
    done
    
    echo "" | tee -a "$RESULTS_FILE"
    echo "Found ${#testable_addons[@]} testable add-ons with releases (excluding version-comparison repos)" | tee -a "$RESULTS_FILE"
    
    # Second pass: run tests on testable addons
    echo "" | tee -a "$RESULTS_FILE"
    echo "🔄 Running tests for ${#testable_addons[@]} add-ons..." | tee -a "$RESULTS_FILE"
    
    # Early exit if no testable addons
    if [ ${#testable_addons[@]} -eq 0 ]; then
        echo "⚠️  No testable add-ons found to run tests on" | tee -a "$RESULTS_FILE"
        return 0
    fi
    
    # Debug: Show what we're about to test
    echo "📋 Add-ons to test:" | tee -a "$RESULTS_FILE"
    for addon in "${testable_addons[@]}"; do
        echo "   - $addon" | tee -a "$RESULTS_FILE"
    done
    echo "" | tee -a "$RESULTS_FILE"
    
    # Run tests sequentially
    echo "ℹ️  Running tests sequentially..." | tee -a "$RESULTS_FILE"
    echo "🔍 Debug: About to test ${#testable_addons[@]} addons" | tee -a "$RESULTS_FILE"
    echo "🔍 Debug: First 5 testable_addons: ${testable_addons[0]} ${testable_addons[1]} ${testable_addons[2]} ${testable_addons[3]} ${testable_addons[4]}" | tee -a "$RESULTS_FILE"
    echo "🔍 Debug: Starting for loop..." | tee -a "$RESULTS_FILE"
    local addon_index=0
    for repo_name in "${testable_addons[@]}"; do
        ((addon_index++)) || true
        echo "" | tee -a "$RESULTS_FILE"
        echo "📊 Processing add-on $addon_index of ${#testable_addons[@]}: $repo_name" | tee -a "$RESULTS_FILE"
        
        # Add error handling with detailed logging
        if ! run_addon_tests "$repo_name"; then
            ((failed_count++)) || true
            echo "⚠️  Test failed for $repo_name (failure #$failed_count)" | tee -a "$RESULTS_FILE"
            
            # Check for fail-fast mode
            if [ "$FAIL_FAST" = "true" ]; then
                echo "❌ Fail-fast mode: Stopping after test failure for $repo_name" | tee -a "$RESULTS_FILE"
                break
            fi
        else
            echo "✅ Tests passed for $repo_name" | tee -a "$RESULTS_FILE"
        fi
        
        echo "✅ Completed testing for $repo_name" | tee -a "$RESULTS_FILE"
    done
    echo "🔍 Debug: Finished for loop, tested $addon_index addons" | tee -a "$RESULTS_FILE"
    
    echo "🔍 Debug: test_all_addons returning with failed_count=$failed_count" | tee -a "$RESULTS_FILE"
    return $failed_count
}

# Main execution
echo "=== Testing Add-on Releases ===" | tee -a "$RESULTS_FILE"
echo "Current directory: $(pwd)" | tee -a "$RESULTS_FILE"
echo "Script directory: $SCRIPT_DIR" | tee -a "$RESULTS_FILE"

# Check if environment is set up
if [ "$WP_ENV_SETUP" != "1" ]; then
    echo "❌ Error: WordPress environment not set up. Run setup-environment.sh first." | tee -a "$RESULTS_FILE"
    echo "WP_ENV_SETUP='$WP_ENV_SETUP'" | tee -a "$RESULTS_FILE"
    exit 1
fi

echo "✅ WordPress environment is set up" | tee -a "$RESULTS_FILE"

# Check if we should test a specific addon or all
if [ -n "$SPECIFIC_ADDON" ] && [ "$SPECIFIC_ADDON" != "$TRIGGERING_REPO" ]; then
    # Run tests for specific addon only
    echo "Mode: Testing specific addon: $SPECIFIC_ADDON" | tee -a "$RESULTS_FILE"
    if run_addon_tests "$SPECIFIC_ADDON"; then
        exit 0
    else
        exit 1
    fi
else
    # Test all addons
    echo "Mode: Testing all addons (SPECIFIC_ADDON='$SPECIFIC_ADDON', TRIGGERING_REPO='$TRIGGERING_REPO')" | tee -a "$RESULTS_FILE"
    test_all_addons
    exit $?
fi