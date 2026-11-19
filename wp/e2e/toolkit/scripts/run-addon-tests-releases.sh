#!/bin/bash

# Main orchestrator script for Ninja Forms E2E testing with releases
# This script coordinates the execution of modular test scripts

set -euo pipefail

# Get the directory of this script
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )"

# Source common functions to get environment variables
source "${SCRIPT_DIR}/common-functions.sh"

# Clear results file
> "$RESULTS_FILE"

echo "# Ninja Forms E2E Tests" | tee -a "$RESULTS_FILE"
echo "" | tee -a "$RESULTS_FILE"

# Track overall start time
OVERALL_START_TIME=$(date +%s)

# Initialize exit code
EXIT_CODE=0

# Check for fail-fast mode
FAIL_FAST="${FAIL_FAST:-false}"

# Function to save test results for cleanup script
save_test_results() {
    cat > "${WORKSPACE}/.e2e-test-results" <<EOF
# Test results saved at $(date)
PASSED_ADDONS=(${PASSED_ADDONS[@]})
FAILED_ADDONS=(${FAILED_ADDONS[@]})
SKIPPED_ADDONS=(${SKIPPED_ADDONS[@]})
NO_TESTS_ADDONS=(${NO_TESTS_ADDONS[@]})
EOF
}

# Trap to ensure cleanup runs even if script fails
trap 'save_test_results; "${SCRIPT_DIR}/cleanup-environment.sh" || true' EXIT

# Step 1: Setup environment
SETUP_START=$(date +%s)
if ! "${SCRIPT_DIR}/setup-environment.sh"; then
    echo "❌ Setup failed" | tee -a "$RESULTS_FILE"
    exit 1
fi
log_performance_metric "Environment Setup" "$SETUP_START"

# Step 2: Test local repository
LOCAL_TEST_START=$(date +%s)
"${SCRIPT_DIR}/test-local-repository.sh" || EXIT_CODE=$?
log_performance_metric "Local Repository Test" "$LOCAL_TEST_START"

# Check for fail-fast
if [ "$FAIL_FAST" = "true" ] && [ "$EXIT_CODE" -ne 0 ]; then
    echo "❌ Stopping (fail-fast mode)" | tee -a "$RESULTS_FILE"
    exit $EXIT_CODE
fi

# Save intermediate results
save_test_results

# Step 3: Test addon releases
ADDON_TEST_START=$(date +%s)
"${SCRIPT_DIR}/test-addon-releases.sh" || EXIT_CODE=$?
log_performance_metric "Add-on Tests" "$ADDON_TEST_START"

# Save final results
save_test_results

# Log overall performance
log_performance_metric "Total Test Run" "$OVERALL_START_TIME"

# Display performance summary in collapsed section
echo "" | tee -a "$RESULTS_FILE"
echo "<details><summary>📊 Performance Metrics</summary>" | tee -a "$RESULTS_FILE"
echo "" | tee -a "$RESULTS_FILE"
if [ -f "${WORKSPACE}/.performance-metrics.csv" ]; then
    tail -n +2 "${WORKSPACE}/.performance-metrics.csv" | while IFS=',' read -r timestamp metric duration_sec duration_human; do
        printf "- **%s:** %s\n" "$metric" "$duration_human" | tee -a "$RESULTS_FILE"
    done
fi
echo "" | tee -a "$RESULTS_FILE"
echo "</details>" | tee -a "$RESULTS_FILE"

# Exit with appropriate code
exit $EXIT_CODE