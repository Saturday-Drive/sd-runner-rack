#!/bin/bash

# Common functions and variables for Ninja Forms E2E testing

# Initialize variables
export WORKSPACE="${GITHUB_WORKSPACE:-$(pwd)}"
export RESULTS_FILE="${WORKSPACE}/test-results.txt"
export WP_ENV_DIR="${WORKSPACE}/wp-env-test"
export RELEASES_DIR="${WORKSPACE}/addon-releases"
export CYPRESS_TESTS_DIR="${WORKSPACE}/addon-cypress-tests"
export TRIGGERING_REPO="${GITHUB_REPOSITORY##*/}"
export GITHUB_ORG="Saturday-Drive"

# Set default values for environment variables
# Use :- to handle both unset and empty variables
THEME="${THEME:-twentytwentyfour}"
WP_VERSION="${WP_VERSION:-latest}"
PHP_VERSION="${PHP_VERSION:-8.0}"
BROWSER="${BROWSER:-chrome}"

# Export the variables
export THEME
export WP_VERSION
export PHP_VERSION
export BROWSER

# Arrays to track test results
export FAILED_ADDONS=()
export PASSED_ADDONS=()
export SKIPPED_ADDONS=()
export NO_TESTS_ADDONS=()

# Convert skip list to array
IFS=',' read -ra SKIP_ARRAY <<< "$SKIP_ADDONS"
export SKIP_ARRAY

# Convert add list to array (if provided)
IFS=',' read -ra ADD_ARRAY <<< "$ADD_ADDONS"
export ADD_ARRAY

# Function to sanitize stale file: protocol dependencies
# Developers sometimes commit yarn.lock (or package.json) with local file:
# dependencies (e.g., "file:fxp-builder" for fast-xml-builder) that don't
# exist on other machines or in CI. This function:
#   1. Removes yarn.lock if it contains non-toolkit file: references
#   2. Replaces non-toolkit file: deps in package.json with "*"
#
# Usage: sanitize_file_deps [toolkit_marker]
#   toolkit_marker: string to whitelist (default: "nf-e2e-toolkit")
sanitize_file_deps() {
    local toolkit_marker="${1:-nf-e2e-toolkit}"
    local found_stale=false

    # --- yarn.lock ---
    if [ -f "yarn.lock" ]; then
        # Look for file: references that are NOT the toolkit
        if grep -E '"file:|"file:' yarn.lock | grep -v "$toolkit_marker" | grep -q .; then
            echo "⚠️  yarn.lock contains stale file: dependencies — removing to force fresh resolution" | tee -a "${RESULTS_FILE:-/dev/null}"
            rm -f yarn.lock
            found_stale=true
        fi
    fi

    # --- package.json ---
    if [ -f "package.json" ]; then
        # Check for non-toolkit file: deps and replace with "*"
        node -e "
        const fs = require('fs');
        const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
        const marker = '$toolkit_marker';
        let changed = false;
        for (const section of ['dependencies', 'devDependencies']) {
            if (!pkg[section]) continue;
            for (const [name, ver] of Object.entries(pkg[section])) {
                if (typeof ver === 'string' && ver.startsWith('file:') && !ver.includes(marker)) {
                    console.log('⚠️  Replacing stale file: dep ' + name + ' (' + ver + ') with \"*\"');
                    pkg[section][name] = '*';
                    changed = true;
                }
            }
        }
        if (changed) {
            fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
        }
        " 2>&1 | tee -a "${RESULTS_FILE:-/dev/null}"
    fi

    if [ "$found_stale" = true ]; then
        echo "✅ Stale file: dependencies sanitized" | tee -a "${RESULTS_FILE:-/dev/null}"
    fi
}

# Function to validate input
validate_input() {
    local input="$1"
    local input_name="$2"
    
    # Check for empty input
    if [ -z "$input" ]; then
        echo "❌ Error: $input_name is empty" | tee -a "$RESULTS_FILE"
        return 1
    fi
    
    # Check for dangerous characters that could lead to injection
    case "$input" in
        *[\;\|\&\$\`]*)
            echo "❌ Error: $input_name contains invalid characters" | tee -a "$RESULTS_FILE"
            return 1
            ;;
    esac
    
    return 0
}

# Function to check if addon should be skipped
should_skip() {
    local addon_name="$1"
    
    # Validate input
    if ! validate_input "$addon_name" "addon_name"; then
        return 0 # Skip if invalid
    fi
    
    # If ADD_ADDONS is provided AND not empty, only run addons in that list
    if [ -n "$ADD_ADDONS" ] && [ ${#ADD_ARRAY[@]} -gt 0 ]; then
        # Check if array has any non-empty elements
        local has_items=false
        for add in "${ADD_ARRAY[@]}"; do
            add=$(echo "$add" | xargs) # trim whitespace
            if [ -n "$add" ]; then
                has_items=true
                if [[ "$addon_name" == "$add" ]]; then
                    return 1 # Don't skip
                fi
            fi
        done
        
        # Only skip if we actually have items in the add list
        if [ "$has_items" = true ]; then
            return 0 # Skip if not in add list
        fi
    fi
    
    # Otherwise check skip list
    for skip in "${SKIP_ARRAY[@]}"; do
        skip=$(echo "$skip" | xargs) # trim whitespace
        if [ -n "$skip" ] && [[ "$addon_name" == "$skip" ]]; then
            return 0 # Skip
        fi
    done
    return 1 # Don't skip
}

# Function to download latest release
download_release() {
    local repo_name="$1"
    local target_dir="${2:-${RELEASES_DIR}/${repo_name}}"  # Allow custom target dir
    local org="${3:-$GITHUB_ORG}"  # Allow custom org, default to GITHUB_ORG
    
    mkdir -p "$target_dir"
    
    echo "📦 Downloading latest release for $repo_name..." | tee -a "$RESULTS_FILE"
    
    # Get latest release info
    local release_info
    local api_url="https://api.github.com/repos/${org}/${repo_name}/releases/latest"
    
    if [ -n "$PAT" ]; then
        release_info=$(curl -s -H "Authorization: token $PAT" "$api_url")
    else
        release_info=$(curl -s "$api_url")
    fi
    
    # Extract the asset URL for the main plugin zip file (exclude developer-documentation and source code files)
    # First try to get assets array
    local assets_check=$(echo "$release_info" | jq -r 'type')
    
    if [ "$assets_check" != "object" ]; then
        echo "❌ Invalid release response from GitHub API" | tee -a "$RESULTS_FILE"
        echo "$release_info" | head -10 | tee -a "$RESULTS_FILE"
        return 1
    fi
    
    # Check for API errors
    local api_message=$(echo "$release_info" | jq -r '.message // empty')
    if [ -n "$api_message" ]; then
        echo "⚠️ GitHub API message: $api_message" | tee -a "$RESULTS_FILE"
        if [[ "$api_message" == "Not Found" ]]; then
            echo "❌ Repository or release not found: ${org}/${repo_name}" | tee -a "$RESULTS_FILE"
            return 1
        fi
    fi
    
    # Get the main plugin asset (not developer documentation)
    local asset_name=$(echo "$release_info" | jq -r '.assets[]? | select(.name | endswith(".zip")) | select(.name | contains("developer-documentation") | not) | .name' 2>/dev/null | head -1)
    
    if [ -z "$asset_name" ] || [ "$asset_name" == "null" ]; then
        echo "❌ No suitable release ZIP found for $repo_name" | tee -a "$RESULTS_FILE"
        echo "📋 Available assets:" | tee -a "$RESULTS_FILE"
        echo "$release_info" | jq -r '.assets[]? | .name' 2>/dev/null | tee -a "$RESULTS_FILE"
        return 1
    fi
    
    # Get the API URL and browser URL for the asset
    local api_url=$(echo "$release_info" | jq -r --arg name "$asset_name" '.assets[]? | select(.name == $name) | .url' 2>/dev/null)
    local browser_url=$(echo "$release_info" | jq -r --arg name "$asset_name" '.assets[]? | select(.name == $name) | .browser_download_url' 2>/dev/null)
    
    # Choose URL based on whether we have a PAT
    local asset_url
    if [ -n "$PAT" ]; then
        # Use API URL for authenticated requests
        asset_url="$api_url"
    else
        # Use browser URL for public repos
        asset_url="$browser_url"
    fi
    
    # Validate we have a URL
    if [ -z "$asset_url" ] || [ "$asset_url" == "null" ]; then
        echo "❌ Failed to extract download URL for $asset_name" | tee -a "$RESULTS_FILE"
        return 1
    fi
    
    local filename="$asset_name"
    
    # Download the release
    cd "$target_dir" || {
        echo "❌ Failed to change to directory: $target_dir" | tee -a "$RESULTS_FILE"
        return 1
    }

    # Log download with masked token
    if [ -n "$PAT" ]; then
        local masked_token="***${PAT: -4}"
        echo "📥 Downloading with authentication (token ending: $masked_token)" | tee -a "$RESULTS_FILE"
    fi

    if [ -n "$PAT" ]; then
        # For API URLs, use Bearer token authentication
        if [[ "$asset_url" == *"api.github.com"* ]]; then
            curl -sf -L --progress-bar -H "Authorization: Bearer $PAT" -H "Accept: application/octet-stream" -H "X-GitHub-Api-Version: 2022-11-28" -o "$filename" "$asset_url" || {
                echo "❌ Failed to download $repo_name" | tee -a "$RESULTS_FILE"
                return 1
            }
        else
            # For browser URLs, use token authentication
            curl -sf -L -H "Authorization: token $PAT" -o "$filename" "$asset_url" || {
                echo "❌ Failed to download $repo_name" | tee -a "$RESULTS_FILE"
                return 1
            }
        fi
    else
        curl -sf -L -H "Accept: application/octet-stream" -o "$filename" "$asset_url" || {
            echo "❌ Failed to download $repo_name (private repository requires PAT)" | tee -a "$RESULTS_FILE"
            return 1
        }
    fi
    
    # Verify the downloaded file is a valid ZIP
    if ! unzip -t "$filename" >/dev/null 2>&1; then
        echo "❌ Downloaded file is not a valid ZIP archive" | tee -a "$RESULTS_FILE"
        rm -f "$filename"
        return 1
    fi
    
    # Store the full path to the downloaded ZIP
    local zip_path="$target_dir/$filename"
    
    echo "✅ Downloaded $repo_name release: $zip_path" | tee -a "$RESULTS_FILE"
    
    # Return the ZIP file path via a global variable
    LAST_DOWNLOADED_ZIP_PATH="$zip_path"
    
    return 0
}

# Function to clone repository for cypress tests only
clone_cypress_tests() {
    local repo_name="$1"
    local cypress_path="${CYPRESS_TESTS_DIR}/${repo_name}"
    
    if [ -d "$cypress_path" ]; then
        echo "Cypress tests for $repo_name already exist, pulling latest..." | tee -a "$RESULTS_FILE"
        cd "$cypress_path"
        
        # Check if sparse checkout is enabled
        if [ -f ".git/info/sparse-checkout" ]; then
            # Pull with sparse checkout
            git pull origin main || git pull origin master || true
        else
            # Convert to sparse checkout
            echo "🔄 Converting to sparse checkout..." | tee -a "$RESULTS_FILE"
            # Use pattern mode to ensure we get cypress directory and its contents
            git sparse-checkout init --no-cone
            # Set patterns to include cypress directory and all its contents
            git sparse-checkout set '/*' '!/*/'\
                '/cypress/**' \
                'package.json' \
                'yarn.lock' \
                'package-lock.json' \
                'composer.json' \
                'composer.lock' \
                'cypress.config.js' \
                'cypress.config.ts' \
                'cypress-*.config.js' \
                'cypress-*.config.ts' \
                '*.config.js' \
                '*.config.ts' \
                '.wp-env.json' \
                '.env*'
            git read-tree -m -u HEAD
        fi
    else
        echo "📂 Cloning repository to get cypress tests for $repo_name..." | tee -a "$RESULTS_FILE"
        mkdir -p "$CYPRESS_TESTS_DIR"
        cd "$CYPRESS_TESTS_DIR"
        
        # Use authenticated URL if PAT is available
        local clone_url="https://github.com/${GITHUB_ORG}/${repo_name}.git"
        
        if [ -n "$PAT" ]; then
            # Mask token in logs - show last 4 characters only
            local masked_token="***${PAT: -4}"
            echo "🔑 Using PAT for authentication (ending: $masked_token)" | tee -a "$RESULTS_FILE"
            # Configure git to use the PAT via credential helper instead of embedding in URL
            git config --global credential.helper store
            echo "https://${PAT}:x-oauth-basic@github.com" > ~/.git-credentials
            chmod 600 ~/.git-credentials
        else
            echo "⚠️  No PAT available, attempting unauthenticated clone" | tee -a "$RESULTS_FILE"
        fi
        
        # Use sparse checkout to only get cypress directory and necessary files
        echo "🔍 Cloning repository $repo_name with sparse checkout..." | tee -a "$RESULTS_FILE"
        
        # Clone with sparse checkout and shallow depth
        if ! GIT_TERMINAL_PROMPT=0 git clone --depth=1 --filter=blob:none --sparse "$clone_url" "$repo_name" 2>&1 | grep -v "Filtering content" | tee -a "$RESULTS_FILE"; then
            echo "❌ Failed to clone $repo_name - check PAT permissions" | tee -a "$RESULTS_FILE"
            return 1
        fi
        
        cd "$repo_name"
        
        # Set up sparse checkout to only get cypress directory and dependency files
        # First, disable cone mode to use patterns
        git sparse-checkout init --no-cone
        # Set patterns to include cypress directory and all its contents
        git sparse-checkout set '/*' '!/*/'\
            '/cypress/**' \
            'package.json' \
            'yarn.lock' \
            'package-lock.json' \
            'composer.json' \
            'composer.lock' \
            'cypress.config.js' \
            'cypress.config.ts' \
            'cypress-*.config.js' \
            'cypress-*.config.ts' \
            '*.config.js' \
            '*.config.ts' \
            '.wp-env.json' \
            '.env*'
        
        # Force checkout to apply sparse patterns
        git read-tree -m -u HEAD
        
        echo "✅ Successfully cloned $repo_name with sparse checkout" | tee -a "$RESULTS_FILE"

        # Clean up git credentials if we used PAT
        if [ -n "$PAT" ] && [ -f ~/.git-credentials ]; then
            rm -f ~/.git-credentials
            git config --global --unset credential.helper || true
        fi

        # Check if cypress directory exists
        if [ ! -d "cypress" ]; then
            echo "⚠️  No cypress directory found after sparse checkout" | tee -a "$RESULTS_FILE"
        fi
    fi
    
    return 0
}

# Function to get all ninja-forms-* repositories from GitHub
get_github_repos() {
    local repos=()
    local page=1
    local temp_file="${WORKSPACE}/repos_list.txt"
    
    > "$temp_file"
    
    echo "Fetching repositories from ${GITHUB_ORG}..." >&2
    
    # Use GitHub API to get all repos (paginated)
    while true; do
        local response
        if [ -n "$PAT" ]; then
            response=$(curl -s -H "Authorization: token $PAT" \
                "https://api.github.com/orgs/${GITHUB_ORG}/repos?per_page=100&page=${page}")
        else
            response=$(curl -s "https://api.github.com/orgs/${GITHUB_ORG}/repos?per_page=100&page=${page}")
        fi
        
        # Extract repo names that start with ninja-forms- and don't contain version-comparison
        echo "$response" | jq -r '.[] | select(.name | startswith("ninja-forms-")) | select(.name | contains("version-comparison") | not) | .name' >> "$temp_file"
        
        # Check if we got any results
        local count=$(echo "$response" | jq '. | length')
        if [ "$count" -lt 100 ]; then
            break
        fi
        
        ((page++))
    done
    
    # Read repos into array
    while IFS= read -r repo; do
        if [ -n "$repo" ] && [ "$repo" != "ninja-forms" ]; then
            repos+=("$repo")
        fi
    done < "$temp_file"
    
    rm -f "$temp_file"
    
    # Sort repos
    printf '%s\n' "${repos[@]}" | sort
}

# Function to copy test artifacts
copy_test_artifacts() {
    local addon_name="$1"
    local source_path="$2"
    
    # Ensure the main artifacts directory exists
    mkdir -p "${WORKSPACE}/cypress-artifacts/${addon_name}"
    
    # Copy entire cypress directory structure for better compatibility
    if [ -d "${source_path}/cypress" ]; then
        # Copy screenshots if they exist
        if [ -d "${source_path}/cypress/screenshots" ] && [ "$(ls -A "${source_path}/cypress/screenshots" 2>/dev/null)" ]; then
            mkdir -p "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/screenshots"
            cp -r "${source_path}/cypress/screenshots/"* "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/screenshots/"
            echo "✅ Copied screenshots for ${addon_name}" | tee -a "$RESULTS_FILE"
        fi
        
        # Copy videos if they exist
        if [ -d "${source_path}/cypress/videos" ] && [ "$(ls -A "${source_path}/cypress/videos" 2>/dev/null)" ]; then
            mkdir -p "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/videos"
            cp -r "${source_path}/cypress/videos/"* "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/videos/"
            echo "✅ Copied videos for ${addon_name}" | tee -a "$RESULTS_FILE"
        fi
        
        # Copy downloads if they exist
        if [ -d "${source_path}/cypress/downloads" ] && [ "$(ls -A "${source_path}/cypress/downloads" 2>/dev/null)" ]; then
            mkdir -p "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/downloads"
            cp -r "${source_path}/cypress/downloads/"* "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/downloads/"
            echo "✅ Copied downloads for ${addon_name}" | tee -a "$RESULTS_FILE"
        fi
        
        # Copy support and fixtures for debugging purposes
        if [ -d "${source_path}/cypress/support" ]; then
            mkdir -p "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/support"
            cp -r "${source_path}/cypress/support/"* "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/support/" 2>/dev/null || true
        fi
        
        if [ -d "${source_path}/cypress/fixtures" ]; then
            mkdir -p "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/fixtures"
            cp -r "${source_path}/cypress/fixtures/"* "${WORKSPACE}/cypress-artifacts/${addon_name}/cypress/fixtures/" 2>/dev/null || true
        fi
    fi
    
    # Create a summary file for this addon
    echo "Test artifacts for ${addon_name} - $(date)" > "${WORKSPACE}/cypress-artifacts/${addon_name}/summary.txt"
    echo "Source: ${source_path}" >> "${WORKSPACE}/cypress-artifacts/${addon_name}/summary.txt"
}


# Function to get elapsed time
get_elapsed_time() {
    local start_time="$1"
    local end_time="${2:-$(date +%s)}"
    local elapsed=$((end_time - start_time))
    
    local hours=$((elapsed / 3600))
    local minutes=$(((elapsed % 3600) / 60))
    local seconds=$((elapsed % 60))
    
    if [ $hours -gt 0 ]; then
        printf "%dh %dm %ds" "$hours" "$minutes" "$seconds"
    elif [ $minutes -gt 0 ]; then
        printf "%dm %ds" "$minutes" "$seconds"
    else
        printf "%ds" "$seconds"
    fi
}

# Function to log performance metrics
log_performance_metric() {
    local metric_name="$1"
    local start_time="$2"
    local end_time="${3:-$(date +%s)}"
    
    local elapsed_time=$(get_elapsed_time "$start_time" "$end_time")
    echo "⏱️  Performance: $metric_name took $elapsed_time" | tee -a "$RESULTS_FILE"
    
    # Also save to metrics file for later analysis
    local metrics_file="${WORKSPACE}/.performance-metrics.csv"
    if [ ! -f "$metrics_file" ]; then
        echo "timestamp,metric_name,duration_seconds,duration_human" > "$metrics_file"
    fi
    
    local duration_seconds=$((end_time - start_time))
    echo "$(date -Iseconds),$metric_name,$duration_seconds,$elapsed_time" >> "$metrics_file"
}

