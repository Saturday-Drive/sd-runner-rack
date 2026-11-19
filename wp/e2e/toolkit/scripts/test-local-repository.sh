#!/bin/bash

# Run E2E tests for the current/local repository

set -e

# Get the directory of this script
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"

# Source common functions
source "${SCRIPT_DIR}/common-functions.sh"

# Load environment state if available
if [ -f "${WORKSPACE}/.e2e-env-state" ]; then
    source "${WORKSPACE}/.e2e-env-state"
fi

# Function to run tests for current repository
run_current_repo_tests() {
    echo "" | tee -a "$RESULTS_FILE"
    echo "========================================" | tee -a "$RESULTS_FILE"
    echo "Testing Current Repository: $TRIGGERING_REPO" | tee -a "$RESULTS_FILE"
    echo "========================================" | tee -a "$RESULTS_FILE"
    
    cd "$WORKSPACE"
    
    # Check for cypress directory
    if [ ! -d "cypress" ]; then
        echo "⚠️  No cypress directory found in current repository" | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$TRIGGERING_REPO")
        return 1
    fi
    
    # Check for cypress test files
    if ! find cypress -name "*.test.js" -o -name "*.spec.js" | grep -q .; then
        echo "⚠️  No test files found in cypress directory" | tee -a "$RESULTS_FILE"
        NO_TESTS_ADDONS+=("$TRIGGERING_REPO")
        return 1
    fi
    
    # Dependencies should already be installed by setup-environment.sh
    # No need to run composer install or yarn install again
    
    # Extract plugin slug from repository name (remove GitHub org if present)
    local plugin_slug="${TRIGGERING_REPO}"
    if [[ "$plugin_slug" == *"/"* ]]; then
        plugin_slug="${plugin_slug##*/}"
    fi
    
    # Use override if provided
    if [ -n "$PLUGIN_SLUG_OVERRIDE" ]; then
        plugin_slug="$PLUGIN_SLUG_OVERRIDE"
        echo "Using plugin slug override: $plugin_slug" | tee -a "$RESULTS_FILE"
    fi
    
    # Copy cypress configuration files
    echo "📋 Setting up Cypress configuration..." | tee -a "$RESULTS_FILE"
    cp "${SCRIPT_DIR}/../config/cypress/cypress.config.js" "${WORKSPACE}/cypress.config.js"
    rsync -rc "${SCRIPT_DIR}/../config/cypress/in-cypress/" "${WORKSPACE}/cypress/"
    
    # Set environment variables for Cypress
    export CYPRESS_pluginSlug="${plugin_slug}"
    export CYPRESS_currentRepo="${TRIGGERING_REPO}"
    export CYPRESS_absolutePath="/var/www/html/wp-content/plugins/"
    
    # For ninja-forms core, verify required plugins are active
    if [ "$TRIGGERING_REPO" = "ninja-forms" ]; then
        echo "🔍 Verifying required plugins for core tests..." | tee -a "$RESULTS_FILE"
        cd "$WP_ENV_DIR"
        
        # Check if Failure Reproduction Plugin is active (it should have been installed during setup)
        if ! wp-env run cli wp plugin is-active "Failure-Reproduction-Plugin" &>/dev/null; then
            echo "❌ Failure Reproduction Plugin is not active" | tee -a "$RESULTS_FILE"
            echo "🔍 Checking installed plugins:" | tee -a "$RESULTS_FILE"
            wp-env run cli wp plugin list | tee -a "$RESULTS_FILE"
            return 1
        else
            echo "✅ Failure Reproduction Plugin is active" | tee -a "$RESULTS_FILE"
        fi
        
        # Verify wp nf-data command is available
        echo "🔍 Verifying wp nf-data command..." | tee -a "$RESULTS_FILE"
        
        # Temporarily disable exit on error for command check
        set +e
        wp-env run cli wp nf-data --version &>/dev/null
        local wp_nf_data_exit_code=$?
        set -e
        
        if [ $wp_nf_data_exit_code -eq 0 ]; then
            echo "✅ wp nf-data command is available" | tee -a "$RESULTS_FILE"
        else
            echo "❌ wp nf-data command is not available (exit code: $wp_nf_data_exit_code)" | tee -a "$RESULTS_FILE"
            return 1
        fi
        
        cd "$WORKSPACE"
    fi
    
    # Ensure wp nf-data is available in the test context before running tests
    echo "🔍 Final verification of wp nf-data availability before Cypress..." | tee -a "$RESULTS_FILE"
    
    # Temporarily disable exit on error for this verification
    set +e
    wp-env run cli wp nf-data --version &>/dev/null
    local final_check_exit_code=$?
    
    if [ $final_check_exit_code -ne 0 ]; then
        echo "⚠️ wp nf-data not available, attempting to ensure plugin is loaded..." | tee -a "$RESULTS_FILE"
        # Force WordPress to load all plugins
        wp-env run cli wp eval "do_action('init');" &>/dev/null || true
        # Re-check after forcing init
        wp-env run cli wp nf-data --version &>/dev/null
        final_check_exit_code=$?
        
        if [ $final_check_exit_code -ne 0 ]; then
            echo "❌ Critical: wp nf-data command still not available (exit code: $final_check_exit_code)" | tee -a "$RESULTS_FILE"
            echo "🔍 Checking plugin status..." | tee -a "$RESULTS_FILE"
            wp-env run cli wp plugin list | grep -i "failure" | tee -a "$RESULTS_FILE"
            set -e
            return 1
        fi
    fi
    
    set -e
    
    # Run Cypress tests with timeout and retry logic
    echo "🧪 Running Cypress tests for current repository..." | tee -a "$RESULTS_FILE"
    echo "   Working directory: $(pwd)" | tee -a "$RESULTS_FILE"
    echo "   wp-env directory: $WP_ENV_DIR" | tee -a "$RESULTS_FILE"

    local MAX_RETRIES=2
    local RETRY_COUNT=0
    local test_result=1
    local TEST_TIMEOUT=600  # 10 minutes timeout

    while [ $RETRY_COUNT -le $MAX_RETRIES ]; do
        if [ $RETRY_COUNT -gt 0 ]; then
            echo "⚠️  Retry attempt $RETRY_COUNT of $MAX_RETRIES..." | tee -a "$RESULTS_FILE"
            sleep 5
        fi

        # Run cypress with timeout
        if timeout $TEST_TIMEOUT cypress run --browser "$BROWSER"; then
            echo "✅ Tests passed for $TRIGGERING_REPO" | tee -a "$RESULTS_FILE"
            PASSED_ADDONS+=("$TRIGGERING_REPO")
            test_result=0
            break
        else
            local exit_code=$?
            if [ $exit_code -eq 124 ]; then
                echo "⏱️  Tests timed out after ${TEST_TIMEOUT}s (attempt $((RETRY_COUNT + 1)))" | tee -a "$RESULTS_FILE"
            else
                echo "❌ Tests failed with exit code $exit_code (attempt $((RETRY_COUNT + 1)))" | tee -a "$RESULTS_FILE"
            fi
            RETRY_COUNT=$((RETRY_COUNT + 1))
        fi
    done

    if [ $test_result -ne 0 ]; then
        echo "❌ Tests failed for $TRIGGERING_REPO after $((RETRY_COUNT)) attempts" | tee -a "$RESULTS_FILE"
        FAILED_ADDONS+=("$TRIGGERING_REPO")
    fi
    
    # Copy test artifacts
    copy_test_artifacts "$TRIGGERING_REPO" "$WORKSPACE"
    
    return $test_result
}

# Main execution
echo "=== Testing Local Repository ===" | tee -a "$RESULTS_FILE"

# Check if environment is set up
if [ "$WP_ENV_SETUP" != "1" ]; then
    echo "❌ Error: WordPress environment not set up. Run setup-environment.sh first." | tee -a "$RESULTS_FILE"
    exit 1
fi

# Check if we should skip the current repo
if should_skip "$TRIGGERING_REPO"; then
    echo "⏭️  Skipping current repository: $TRIGGERING_REPO" | tee -a "$RESULTS_FILE"
    SKIPPED_ADDONS+=("$TRIGGERING_REPO")
    exit 0
fi

# Run tests
if run_current_repo_tests; then
    exit 0
else
    # Check if it was just no tests vs actual failure
    for addon in "${NO_TESTS_ADDONS[@]}"; do
        if [ "$addon" == "$TRIGGERING_REPO" ]; then
            # No tests found, not a failure
            exit 0
        fi
    done
    # Actual test failure
    exit 1
fi