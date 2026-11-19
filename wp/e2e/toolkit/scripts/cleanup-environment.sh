#!/bin/bash

# Clean up test environment after E2E testing

set -e

# Get the directory of this script
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"

# Source common functions
source "${SCRIPT_DIR}/common-functions.sh"

# Load environment state if available
if [ -f "${WORKSPACE}/.e2e-env-state" ]; then
    source "${WORKSPACE}/.e2e-env-state"
fi

# Function to generate test summary
generate_summary() {
    echo "" | tee -a "$RESULTS_FILE"
    echo "## Test Results" | tee -a "$RESULTS_FILE"

    # Summary counts
    local total_tests=$((${#PASSED_ADDONS[@]} + ${#FAILED_ADDONS[@]}))
    echo "✅ **${#PASSED_ADDONS[@]}** passed | ❌ **${#FAILED_ADDONS[@]}** failed | ⏭️ **${#SKIPPED_ADDONS[@]}** skipped | ⚠️ **${#NO_TESTS_ADDONS[@]}** no tests" | tee -a "$RESULTS_FILE"
    echo "" | tee -a "$RESULTS_FILE"

    # Only show failures and their details
    if [ ${#FAILED_ADDONS[@]} -gt 0 ]; then
        echo "<details><summary>❌ Failed Tests (${#FAILED_ADDONS[@]})</summary>" | tee -a "$RESULTS_FILE"
        echo "" | tee -a "$RESULTS_FILE"
        for addon in "${FAILED_ADDONS[@]}"; do
            echo "- $addon" | tee -a "$RESULTS_FILE"
        done
        echo "" | tee -a "$RESULTS_FILE"
        echo "</details>" | tee -a "$RESULTS_FILE"
        echo "" | tee -a "$RESULTS_FILE"
    fi

    # Collapse passed tests into a details section
    if [ ${#PASSED_ADDONS[@]} -gt 0 ]; then
        echo "<details><summary>✅ Passed Tests (${#PASSED_ADDONS[@]})</summary>" | tee -a "$RESULTS_FILE"
        echo "" | tee -a "$RESULTS_FILE"
        for addon in "${PASSED_ADDONS[@]}"; do
            echo "- $addon" | tee -a "$RESULTS_FILE"
        done
        echo "" | tee -a "$RESULTS_FILE"
        echo "</details>" | tee -a "$RESULTS_FILE"
        echo "" | tee -a "$RESULTS_FILE"
    fi

    # Collapse skipped and no-test addons
    if [ ${#SKIPPED_ADDONS[@]} -gt 0 ]; then
        echo "<details><summary>⏭️ Skipped (${#SKIPPED_ADDONS[@]})</summary>" | tee -a "$RESULTS_FILE"
        echo "" | tee -a "$RESULTS_FILE"
        for addon in "${SKIPPED_ADDONS[@]}"; do
            echo "- $addon" | tee -a "$RESULTS_FILE"
        done
        echo "" | tee -a "$RESULTS_FILE"
        echo "</details>" | tee -a "$RESULTS_FILE"
        echo "" | tee -a "$RESULTS_FILE"
    fi

    if [ ${#NO_TESTS_ADDONS[@]} -gt 0 ]; then
        echo "<details><summary>⚠️ No Tests Found (${#NO_TESTS_ADDONS[@]})</summary>" | tee -a "$RESULTS_FILE"
        echo "" | tee -a "$RESULTS_FILE"
        for addon in "${NO_TESTS_ADDONS[@]}"; do
            echo "- $addon" | tee -a "$RESULTS_FILE"
        done
        echo "" | tee -a "$RESULTS_FILE"
        echo "</details>" | tee -a "$RESULTS_FILE"
        echo "" | tee -a "$RESULTS_FILE"
    fi
}

# Function to stop wp-env
stop_wp_env() {
    if [ -d "$WP_ENV_DIR" ]; then
        echo "🛑 Stopping wp-env..."
        cd "$WP_ENV_DIR"
        wp-env stop || true
        echo "✅ wp-env stopped"
    fi
}

# Function to clean up directories
cleanup_directories() {
    if [ "${CLEANUP_REPOS}" == "true" ]; then
        echo "🧹 Cleaning up test directories..."

        if [ -d "$RELEASES_DIR" ]; then
            rm -rf "$RELEASES_DIR"
        fi

        if [ -d "$CYPRESS_TESTS_DIR" ]; then
            rm -rf "$CYPRESS_TESTS_DIR"
        fi

        if [ -d "$WP_ENV_DIR" ]; then
            rm -rf "$WP_ENV_DIR"
        fi

        echo "✅ Cleanup completed"
    fi

    # Always clean up environment state file
    if [ -f "${WORKSPACE}/.e2e-env-state" ]; then
        rm -f "${WORKSPACE}/.e2e-env-state"
    fi
}

# Main execution
# Load test results if saved
if [ -f "${WORKSPACE}/.e2e-test-results" ]; then
    source "${WORKSPACE}/.e2e-test-results"
fi

# Generate summary (this will be empty if no tests were run)
generate_summary

# Stop wp-env
stop_wp_env

# Clean up directories
cleanup_directories

# Determine exit code based on test results
if [ ${#FAILED_ADDONS[@]} -gt 0 ]; then
    exit 1
else
    exit 0
fi