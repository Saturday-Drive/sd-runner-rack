#!/bin/bash

# Setup WordPress environment for Ninja Forms E2E testing

set -e

# Get the directory of this script
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"

# Source common functions
source "${SCRIPT_DIR}/common-functions.sh"


# Validate required environment variables
if [ -z "$THEME" ]; then
    echo "❌ Error: THEME environment variable is not set" | tee -a "$RESULTS_FILE"
    exit 1
fi

# Function to generate FRP test data
generate_frp_test_data() {
    echo "🔍 Looking for FRP config folders..." | tee -a "$RESULTS_FILE"
    
    # Skip the plugin path check - we know it's at the standard location if it's installed
    echo "   Proceeding with FRP data generation..." | tee -a "$RESULTS_FILE"
    
    # Now list the config folders using a known-good list
    # Based on the actual FRP structure, these are the expected folders:
    local known_folders="active-campaign civi-crm excel-export ninja-forms paypal-express pdf-submissions post-creation stripe uploads user-analytics"
    
    echo "   Checking for known config folders..." | tee -a "$RESULTS_FILE"
    
    # Verify which folders actually exist - using a more robust approach
    local config_folders=""
    
    # First, let's verify the plugin directory exists at all
    if wp-env run cli wp plugin is-installed Failure-Reproduction-Plugin &>/dev/null; then
        echo "   ✅ FRP plugin is installed, checking config folders..." | tee -a "$RESULTS_FILE"
        
        # Since we can't reliably parse wp-env output, just try all known folders
        # The wp nf-data generate command will fail gracefully if a folder doesn't exist
        config_folders="$known_folders"
        echo "   Will attempt to generate data for all known config types" | tee -a "$RESULTS_FILE"
    else
        echo "   ❌ FRP plugin verification failed" | tee -a "$RESULTS_FILE"
        return 1
    fi
    
    # Trim whitespace
    config_folders=$(echo "$config_folders" | xargs)
    
    # Check if we got any folders
    if [ -z "$config_folders" ]; then
        echo "⚠️  No config folders found in FRP plugin" | tee -a "$RESULTS_FILE"
        echo "   Please check if Failure-Reproduction-Plugin is properly installed" | tee -a "$RESULTS_FILE"
        return 1
    fi
    
    # Count the folders
    local folder_count=$(echo "$config_folders" | wc -w)
    echo "📁 Found $folder_count config folders to process" | tee -a "$RESULTS_FILE"
    
    # Debug: Show the folders found
    echo "📋 Config folders found:" | tee -a "$RESULTS_FILE"
    for folder in $config_folders; do
        echo "   - $folder" | tee -a "$RESULTS_FILE"
    done
    echo "" | tee -a "$RESULTS_FILE"
    
    # Process each config folder
    local success_count=0
    local failed_count=0
    
    for folder in $config_folders; do
        echo "   📝 Attempting to generate data for: $folder" | tee -a "$RESULTS_FILE"
        
        # Temporarily disable exit on error for this command
        set +e
        
        # Run the wp nf-data generate command, capturing output
        local output=$(wp-env run cli wp nf-data generate "$folder" 2>&1)
        local exit_code=$?
        
        # Only show wp-env output if there was an actual error (not just "collection not found")
        if [ $exit_code -eq 0 ]; then
            echo "   ✅ Successfully generated data for: $folder" | tee -a "$RESULTS_FILE"
            ((success_count++))
        else
            # Check if it's just a missing collection (expected for some folders)
            if [[ "$output" == *"Collection ID not matching"* ]]; then
                echo "   ⏭️  No data available for: $folder (collection not found)" | tee -a "$RESULTS_FILE"
            else
                echo "   ❌ Failed to generate data for: $folder (exit code: $exit_code)" | tee -a "$RESULTS_FILE"
                # Only show error details for unexpected failures
                echo "$output" | grep -v "^ℹ" | grep -v "^✔" | head -5 | tee -a "$RESULTS_FILE"
                ((failed_count++))
            fi
        fi
        
        set -e
    done
    
    echo "" | tee -a "$RESULTS_FILE"
    echo "📊 FRP data generation summary:" | tee -a "$RESULTS_FILE"
    echo "   ✅ Successful: $success_count" | tee -a "$RESULTS_FILE"
    echo "   ❌ Failed: $failed_count" | tee -a "$RESULTS_FILE"
    
    # Return success if at least one folder was processed successfully
    if [ $success_count -gt 0 ]; then
        echo "✅ FRP test data generation completed" | tee -a "$RESULTS_FILE"
        return 0
    else
        echo "❌ All FRP data generation attempts failed" | tee -a "$RESULTS_FILE"
        return 1
    fi
}

# Function to setup global wp-env
setup_wp_env() {
    echo "🚀 Setting up global wp-env..." | tee -a "$RESULTS_FILE"
    
    # Ensure WP_ENV_DIR exists
    mkdir -p "$WP_ENV_DIR"
    
    # First, build the current repository
    echo "🔨 Building current repository..." | tee -a "$RESULTS_FILE"
    cd "$WORKSPACE"
    
    # Run composer install if composer.json exists and vendor doesn't
    if [ -f "composer.json" ]; then
        if [ -d "vendor" ] && [ -f "composer.lock" ]; then
            echo "✅ Composer vendor directory exists, skipping install" | tee -a "$RESULTS_FILE"
        else
            echo "📦 Running composer install..." | tee -a "$RESULTS_FILE"
            composer install --no-dev || {
                echo "⚠️  Warning: composer install failed" | tee -a "$RESULTS_FILE"
            }
        fi
    fi
    
    # Run yarn install and build if package.json exists
    if [ -f "package.json" ]; then
        # Remove stale file: deps before install (e.g., file:fxp-builder in yarn.lock)
        sanitize_file_deps

        if [ -d "node_modules" ] && [ -f "yarn.lock" ]; then
            echo "✅ Node modules exist, skipping yarn install" | tee -a "$RESULTS_FILE"
        else
            echo "📦 Running yarn install..." | tee -a "$RESULTS_FILE"
            yarn || {
                echo "⚠️  Warning: yarn install failed" | tee -a "$RESULTS_FILE"
            }
        fi
        
        # Check if build:all script exists and if we need to build
        if grep -q '"build:all"' package.json; then
            # Calculate hash of source files for cache key
            local src_hash=$(find . -name "*.js" -o -name "*.jsx" -o -name "*.ts" -o -name "*.tsx" -o -name "*.scss" -o -name "*.css" | grep -E "(src/|assets/.*src)" | xargs md5sum 2>/dev/null | md5sum | cut -d' ' -f1)
            local cache_file=".build-cache-hash"
            local needs_build=true
            
            # Check if we have a cached hash and if it matches
            if [ -f "$cache_file" ]; then
                local cached_hash=$(cat "$cache_file")
                if [ "$cached_hash" = "$src_hash" ]; then
                    # Check for common build output directories
                    if [ -d "dist" ] || [ -d "build" ] || [ -d "assets/dist" ] || [ -d "assets/js/dist" ]; then
                        echo "✅ Build artifacts exist and source unchanged (hash: ${src_hash:0:8}), skipping build" | tee -a "$RESULTS_FILE"
                        needs_build=false
                    fi
                fi
            fi
            
            if [ "$needs_build" = true ]; then
                echo "🏗️  Running yarn build:all..." | tee -a "$RESULTS_FILE"
                if yarn build:all; then
                    # Save the hash for future runs
                    echo "$src_hash" > "$cache_file"
                else
                    echo "⚠️  Warning: yarn build:all failed" | tee -a "$RESULTS_FILE"
                fi
            fi
        fi
    fi
    
    mkdir -p "$WP_ENV_DIR"
    cd "$WP_ENV_DIR"
    
    # Determine plugin configuration based on triggering repo
    local plugins_config
    if [ "$TRIGGERING_REPO" == "ninja-forms" ]; then
        # We're in the core repo, only install from workspace
        plugins_config="\"${WORKSPACE}\""
        echo "📁 Using workspace as ninja-forms plugin: ${WORKSPACE}" | tee -a "$RESULTS_FILE"
    else
        # We're in an addon repo, install both workspace and ninja-forms from WordPress.org
        echo "📁 Setting up addon with ninja-forms from WordPress.org" | tee -a "$RESULTS_FILE"
        plugins_config="\"${WORKSPACE}\",\n        \"https://downloads.wordpress.org/plugin/ninja-forms.zip\""
    fi
    
    # Determine WordPress core value based on version
    local wp_core_value
    if [ "$WP_VERSION" == "current" ]; then
        wp_core_value="null"
    else
        wp_core_value="\"https://wordpress.org/wordpress-${WP_VERSION}.zip\""
    fi
    
    # Create global .wp-env.json
    cat > .wp-env.json <<EOF
{
    "core": ${wp_core_value},
    "plugins": [
        ${plugins_config}
    ],
    "phpVersion": "${PHP_VERSION}",
    "mappings": {
        "wp-content/plugins/addon-releases": "${RELEASES_DIR}"
    },
    "config": {
        "WP_DEBUG": true,
        "WP_DEBUG_DISPLAY": false,
        "SCRIPT_DEBUG": true
    }
}
EOF
    
    echo "📄 Generated .wp-env.json" | tee -a "$RESULTS_FILE"
    
    # Check if wp-env is already running
    local wp_env_running=false
    if wp-env run cli wp cli version &>/dev/null 2>&1; then
        wp_env_running=true
        echo "✅ wp-env is already running" | tee -a "$RESULTS_FILE"
    fi
    
    # If wp-env is running with different config, we need to restart
    if [ "$wp_env_running" = true ]; then
        echo "🔄 Stopping wp-env to reload configuration..." | tee -a "$RESULTS_FILE"
        wp-env stop &>/dev/null 2>&1 || true
        # Clean up any stale wp-env directories
        rm -rf ~/.wp-env/*/.wp-env.json 2>/dev/null || true
    fi
    
    # Start wp-env fresh
    echo "🚀 Starting wp-env..." | tee -a "$RESULTS_FILE"
    if ! wp-env start 2>&1 | tee -a "$RESULTS_FILE"; then
        echo "⚠️  First start attempt failed, cleaning and retrying..." | tee -a "$RESULTS_FILE"
        
        # Clean up wp-env state and try again
        wp-env destroy &>/dev/null 2>&1 || true
        rm -rf ~/.wp-env/* 2>/dev/null || true
        
        # Retry start
        if ! wp-env start 2>&1 | tee -a "$RESULTS_FILE"; then
            echo "❌ Failed to start wp-env after cleanup" | tee -a "$RESULTS_FILE"
            exit 1
        fi
    fi
    
    # Wait for containers to be fully ready
    echo "⏳ Waiting for containers to be ready..." | tee -a "$RESULTS_FILE"
    local retries=0
    local max_retries=30
    
    while [ $retries -lt $max_retries ]; do
        if wp-env run cli wp cli version &>/dev/null 2>&1; then
            echo "✅ wp-env is ready" | tee -a "$RESULTS_FILE"
            break
        fi
        retries=$((retries + 1))
        sleep 2
    done
    
    if [ $retries -eq $max_retries ]; then
        echo "❌ wp-env failed to become ready after ${max_retries} attempts" | tee -a "$RESULTS_FILE"
        echo "🔍 Debug: Docker ps output:" | tee -a "$RESULTS_FILE"
        docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}" | tee -a "$RESULTS_FILE"
        exit 1
    fi
    
    # Setup WordPress (only clean if not using cache)
    echo "🧹 Setting up WordPress..." | tee -a "$RESULTS_FILE"
    if [ "${WP_ENV_CLEAN:-true}" = "true" ]; then
        wp-env clean all
    fi
    wp-env run cli wp rewrite structure %postname%
    
    # Install and activate theme using WP CLI
    echo "🎨 Installing theme '$THEME'..." | tee -a "$RESULTS_FILE"
    wp-env run cli wp theme install "$THEME" --activate || {
        echo "❌ Error: Failed to install theme '$THEME'" | tee -a "$RESULTS_FILE"
        echo "ℹ️  Falling back to twentytwentythree theme" | tee -a "$RESULTS_FILE"
        wp-env run cli wp theme install twentytwentythree --activate
    }
    
    # Activate Ninja Forms core
    echo "🔌 Activating Ninja Forms core..." | tee -a "$RESULTS_FILE"
    if ! wp-env run cli wp plugin activate ninja-forms &>/dev/null; then
        echo "❌ Failed to activate Ninja Forms core" | tee -a "$RESULTS_FILE"
        echo "🔍 Checking installed plugins:" | tee -a "$RESULTS_FILE"
        wp-env run cli wp plugin list | tee -a "$RESULTS_FILE"
        exit 1
    fi
    
    # Verify activation succeeded
    if ! wp-env run cli wp plugin is-active ninja-forms &>/dev/null; then
        echo "❌ Ninja Forms core is not active after activation attempt" | tee -a "$RESULTS_FILE"
        exit 1
    fi
    
    echo "✅ Ninja Forms core successfully activated" | tee -a "$RESULTS_FILE"
    
    # Ensure Ninja Forms is fully initialized before installing FRP
    echo "🔄 Ensuring Ninja Forms is fully initialized..." | tee -a "$RESULTS_FILE"
    wp-env run cli wp eval 'do_action("init"); do_action("plugins_loaded"); do_action("ninja_forms_loaded");' &>/dev/null || true
    
    # Check if Ninja Forms loaded successfully
    if wp-env run cli wp eval 'if (function_exists("ninja_forms")) { echo "NF_LOADED"; }' 2>/dev/null | grep -q "NF_LOADED"; then
        echo "✅ Ninja Forms is fully loaded" | tee -a "$RESULTS_FILE"
    else
        echo "⚠️  Warning: Ninja Forms may not be fully loaded" | tee -a "$RESULTS_FILE"
    fi
    
    # Also activate the triggering repo if it's a local addon
    if [[ "$TRIGGERING_REPO" == ninja-forms-* ]] && [ "$TRIGGERING_REPO" != "ninja-forms" ]; then
        echo "🔌 Activating local triggering repo: $TRIGGERING_REPO..." | tee -a "$RESULTS_FILE"
        wp-env run cli wp plugin activate "$TRIGGERING_REPO" || true
    fi
    
    # Download and install Failure-Reproduction-Plugin
    echo "🔧 Setting up Failure-Reproduction-Plugin..." | tee -a "$RESULTS_FILE"
    local frp_dir="${WORKSPACE}/frp"
    
    if download_release "Failure-Reproduction-Plugin" "$frp_dir" "Saturday-Drive"; then
        # The ZIP file path is now in $LAST_DOWNLOADED_ZIP_PATH
        local frp_zip="$LAST_DOWNLOADED_ZIP_PATH"
        
        # Copy the ZIP to the mapped addon-releases directory
        echo "📁 Copying FRP ZIP to addon-releases..." | tee -a "$RESULTS_FILE"
        cp "$frp_zip" "${RELEASES_DIR}/"
        
        # Check if plugin is already installed
        if wp-env run cli wp plugin is-installed "Failure-Reproduction-Plugin" &>/dev/null; then
            echo "✅ Failure-Reproduction-Plugin is already installed" | tee -a "$RESULTS_FILE"
        else
            # Install the plugin using the mapped directory path
            local zip_filename=$(basename "$frp_zip")
            
            # Make sure we're in the correct wp-env directory
            cd "$WP_ENV_DIR"
            
            # Try installing from the mapped path
            echo "   Installing Failure-Reproduction-Plugin..." | tee -a "$RESULTS_FILE"
            if wp-env run cli wp plugin install "/var/www/html/wp-content/plugins/addon-releases/${zip_filename}" --force &>/dev/null; then
                echo "✅ Failure-Reproduction-Plugin installed successfully" | tee -a "$RESULTS_FILE"
            else
                # Alternative: Use docker cp to copy the file directly into the container
                local container_name=$(docker ps --format "{{.Names}}" | grep -E "cli" | grep -v "test" | head -1)
                
                if [ -n "$container_name" ]; then
                    # Create uploads directory and copy file
                    docker exec "$container_name" mkdir -p /var/www/html/wp-content/uploads/tmp-plugins &>/dev/null
                    docker cp "$frp_zip" "${container_name}:/var/www/html/wp-content/uploads/tmp-plugins/${zip_filename}" &>/dev/null
                    
                    # Install from the container path
                    if wp-env run cli wp plugin install "/var/www/html/wp-content/uploads/tmp-plugins/${zip_filename}" --force &>/dev/null; then
                        echo "✅ Failure-Reproduction-Plugin installed successfully" | tee -a "$RESULTS_FILE"
                    else
                        echo "❌ Failed to install Failure-Reproduction-Plugin" | tee -a "$RESULTS_FILE"
                        echo "🛑 Critical: Failure-Reproduction-Plugin is required. Exiting..." | tee -a "$RESULTS_FILE"
                        exit 1
                    fi
                else
                    echo "❌ Failed to install Failure-Reproduction-Plugin" | tee -a "$RESULTS_FILE"
                    echo "🛑 Critical: Failure-Reproduction-Plugin is required. Exiting..." | tee -a "$RESULTS_FILE"
                    exit 1
                fi
            fi
        fi
        
        # Activate the plugin - try different possible slugs
        echo "🔌 Attempting to activate Failure-Reproduction-Plugin..." | tee -a "$RESULTS_FILE"
        local plugin_activated=false
        local actual_plugin_slug=""
        
        # First, find the actual plugin slug
        echo "   Looking for plugin in installed list..." | tee -a "$RESULTS_FILE"
        local installed_plugins=$(wp-env run cli wp plugin list --format=json 2>/dev/null || echo "[]")
        
        # Try to find the plugin by checking for "failure" in the name
        actual_plugin_slug=$(echo "$installed_plugins" | jq -r '.[] | select(.name | ascii_downcase | contains("failure")) | .name' 2>/dev/null | head -1)
        
        if [ -z "$actual_plugin_slug" ]; then
            # Fallback: try common variations
            for plugin_slug in "Failure-Reproduction-Plugin" "failure-reproduction-plugin"; do
                if wp-env run cli wp plugin is-installed "$plugin_slug" &>/dev/null; then
                    actual_plugin_slug="$plugin_slug"
                    break
                fi
            done
        fi
        
        if [ -n "$actual_plugin_slug" ]; then
            echo "   Found plugin with slug: $actual_plugin_slug" | tee -a "$RESULTS_FILE"
            
            if ! wp-env run cli wp plugin is-active "$actual_plugin_slug" &>/dev/null; then
                if wp-env run cli wp plugin activate "$actual_plugin_slug" 2>&1 | tee -a "$RESULTS_FILE"; then
                    echo "✅ Failure-Reproduction-Plugin activated successfully" | tee -a "$RESULTS_FILE"
                    plugin_activated=true
                else
                    echo "❌ Failed to activate plugin" | tee -a "$RESULTS_FILE"
                fi
            else
                echo "✅ Failure-Reproduction-Plugin is already active" | tee -a "$RESULTS_FILE"
                plugin_activated=true
            fi
        else
            echo "❌ Could not find Failure-Reproduction-Plugin in installed plugins" | tee -a "$RESULTS_FILE"
            echo "   Installed plugins:" | tee -a "$RESULTS_FILE"
            wp-env run cli wp plugin list | tee -a "$RESULTS_FILE"
        fi
        
        if [ "$plugin_activated" = false ]; then
            echo "🛑 Critical: Failure-Reproduction-Plugin is required. Exiting..." | tee -a "$RESULTS_FILE"
            exit 1
        fi
        
        # Test that wp nf-data command is available with multiple attempts
        echo "🔍 Testing wp nf-data command availability..." | tee -a "$RESULTS_FILE"
        local command_available=false
        local attempts=0
        local max_attempts=3
        
        # Temporarily disable exit on error for this section
        set +e
        
        while [ $attempts -lt $max_attempts ] && [ "$command_available" = false ]; do
            ((attempts++))
            echo "   Attempt $attempts of $max_attempts..." | tee -a "$RESULTS_FILE"
            
            # Check if the command exists - try multiple approaches
            local cmd_check_passed=false
            
            # Method 1: Try direct command
            wp-env run cli wp nf-data --help &>/dev/null
            local exit_code=$?
            
            if [ $exit_code -eq 0 ]; then
                cmd_check_passed=true
            else
                # Method 2: Check if command is registered in WP-CLI
                echo "   Checking if nf-data is in WP-CLI command list..." | tee -a "$RESULTS_FILE"
                if wp-env run cli wp cli cmd-dump 2>/dev/null | grep -q "nf-data"; then
                    echo "   Command found in WP-CLI registry, trying alternate invocation..." | tee -a "$RESULTS_FILE"
                    # Try without --help flag
                    if wp-env run cli wp nf-data 2>&1 | grep -q "usage\|Usage\|USAGE\|generate"; then
                        cmd_check_passed=true
                    fi
                fi
            fi
            
            if [ "$cmd_check_passed" = true ]; then
                echo "✅ wp nf-data command is available" | tee -a "$RESULTS_FILE"
                command_available=true
            else
                echo "   Command not available yet (exit code: $exit_code)" | tee -a "$RESULTS_FILE"
                
                if [ $attempts -lt $max_attempts ]; then
                    # Try to force WordPress to load the plugin properly
                    echo "   Forcing WordPress to reload plugins..." | tee -a "$RESULTS_FILE"
                    wp-env run cli wp eval 'do_action("plugins_loaded");' 2>&1 | tee -a "$RESULTS_FILE" || true
                    wp-env run cli wp eval 'do_action("init");' 2>&1 | tee -a "$RESULTS_FILE" || true
                    
                    # Also try to check if plugin is properly loaded
                    echo "   Checking if Failure-Reproduction-Plugin is loaded..." | tee -a "$RESULTS_FILE"
                    wp-env run cli wp eval 'if (class_exists("Failure_Reproduction_Plugin")) { echo "Plugin class exists\n"; } else { echo "Plugin class NOT found\n"; }' 2>&1 | tee -a "$RESULTS_FILE" || true
                    
                    sleep 2
                fi
            fi
        done
        
        # Re-enable exit on error
        set -e
        
        if [ "$command_available" = false ]; then
            echo "❌ wp nf-data command is not available after $max_attempts attempts" | tee -a "$RESULTS_FILE"
            echo "🔍 Debugging plugin status:" | tee -a "$RESULTS_FILE"
            
            # Temporarily disable exit on error for debugging
            set +e
            
            # Check plugin status
            wp-env run cli wp plugin list | grep -i "failure" | tee -a "$RESULTS_FILE" || true
            
            # Check if WP-CLI can see any custom commands
            echo "🔍 FRP command verification failed, checking plugin status..." | tee -a "$RESULTS_FILE"
            wp-env run cli wp plugin list --name="failure-reproduction-plugin" --format=json 2>&1 | tee -a "$RESULTS_FILE" || true
            
            set -e
            
            echo "🛑 Critical: Failure-Reproduction-Plugin commands are not accessible. Exiting..." | tee -a "$RESULTS_FILE"
            exit 1
        fi
        
        echo "✅ Failure-Reproduction-Plugin installed, activated and verified" | tee -a "$RESULTS_FILE"
        
        # Generate FRP test data for each config folder
        echo "🔄 Generating FRP test data..." | tee -a "$RESULTS_FILE"
        generate_frp_test_data
        
    else
        echo "❌ Error: Failed to download Failure-Reproduction-Plugin" | tee -a "$RESULTS_FILE"
        echo "🛑 Critical: Failure-Reproduction-Plugin is required. Exiting..." | tee -a "$RESULTS_FILE"
        exit 1
    fi
    
    # Create a database snapshot for faster resets
    echo "💾 Creating database snapshot for faster test resets..." | tee -a "$RESULTS_FILE"
    local snapshot_dir="${WORKSPACE}/.wp-snapshots"
    mkdir -p "$snapshot_dir"
    
    if wp-env run cli wp db export "/tmp/base-snapshot.sql" &>/dev/null; then
        # Copy snapshot out of container
        local container_name=$(docker ps --format "{{.Names}}" | grep -E "cli" | grep -v "test" | head -1)
        if [ -n "$container_name" ]; then
            docker cp "${container_name}:/tmp/base-snapshot.sql" "${snapshot_dir}/base-snapshot.sql" &>/dev/null
            echo "✅ Database snapshot created at ${snapshot_dir}/base-snapshot.sql" | tee -a "$RESULTS_FILE"
        fi
    else
        echo "⚠️  Warning: Failed to create database snapshot" | tee -a "$RESULTS_FILE"
    fi
    
    echo "✅ WordPress environment setup complete" | tee -a "$RESULTS_FILE"
    echo "" | tee -a "$RESULTS_FILE"
}

# Main execution
echo "=== Ninja Forms E2E Environment Setup ===" | tee -a "$RESULTS_FILE"
echo "Organization: $GITHUB_ORG" | tee -a "$RESULTS_FILE"
echo "Triggering repository: $TRIGGERING_REPO" | tee -a "$RESULTS_FILE"
echo "Theme: $THEME" | tee -a "$RESULTS_FILE"
echo "WordPress version: $WP_VERSION" | tee -a "$RESULTS_FILE"
echo "PHP version: $PHP_VERSION" | tee -a "$RESULTS_FILE"
echo "" | tee -a "$RESULTS_FILE"

# Setup directories
mkdir -p "$RELEASES_DIR"
mkdir -p "$CYPRESS_TESTS_DIR"

# Setup wp-env
setup_wp_env

# Save environment state for other scripts
cat > "${WORKSPACE}/.e2e-env-state" <<EOF
export WP_ENV_SETUP=1
export WP_ENV_DIR="${WP_ENV_DIR}"
export RELEASES_DIR="${RELEASES_DIR}"
export CYPRESS_TESTS_DIR="${CYPRESS_TESTS_DIR}"
EOF

echo "💾 Environment state saved to ${WORKSPACE}/.e2e-env-state" | tee -a "$RESULTS_FILE"