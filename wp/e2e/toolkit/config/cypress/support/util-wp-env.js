/**
 * Utility functions for wp-env debugging and diagnostics
 * Use these to troubleshoot wp-env command failures in Cypress tests
 */

const precli = Cypress.env("precli") || "wp-env run cli ";

/**
 * Diagnostic: Check if wp-env command is accessible
 * @returns {Cypress.Chainable} - Chain with diagnostic information
 */
export function checkWpEnvAccess() {
    cy.log('🔍 Checking wp-env accessibility...');

    // Check PATH
    cy.exec('echo $PATH', { failOnNonZeroExit: false })
        .then((result) => {
            cy.log('Current PATH:', result.stdout);

            // Check if wp-env is in PATH
            return cy.exec('which wp-env', { failOnNonZeroExit: false });
        })
        .then((result) => {
            if (result.code === 0) {
                cy.log('✅ wp-env found at:', result.stdout);
            } else {
                cy.log('❌ wp-env not found in PATH');
                cy.log('Stderr:', result.stderr);
            }

            // Check working directory
            return cy.exec('pwd');
        })
        .then((result) => {
            cy.log('Working directory:', result.stdout);

            // Try to run wp-env with full diagnostics
            return cy.exec(precli + 'wp --info', {
                failOnNonZeroExit: false,
                timeout: 30000,
                env: {
                    ...process.env,
                    NODE_TLS_REJECT_UNAUTHORIZED: '0'
                }
            });
        })
        .then((result) => {
            if (result.code === 0) {
                cy.log('✅ wp-env is working!');
                cy.log('WP-CLI Info:', result.stdout);
            } else {
                cy.log('❌ wp-env command failed');
                cy.log('Exit code:', result.code);
                cy.log('Stdout:', result.stdout);
                cy.log('Stderr:', result.stderr);
            }
        });
}

/**
 * Diagnostic: Check Docker containers status
 * @returns {Cypress.Chainable}
 */
export function checkDockerContainers() {
    cy.log('🔍 Checking Docker containers...');

    cy.exec('docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"', {
        failOnNonZeroExit: false
    }).then((result) => {
        if (result.code === 0) {
            cy.log('Docker containers:', result.stdout);
        } else {
            cy.log('❌ Failed to list Docker containers');
            cy.log('Error:', result.stderr);
        }
    });
}

/**
 * Diagnostic: Check wp-env environment state
 * @returns {Cypress.Chainable}
 */
export function checkWpEnvState() {
    cy.log('🔍 Checking wp-env state...');

    // Check if .wp-env.json exists
    cy.exec('test -f .wp-env.json && echo "exists" || echo "missing"')
        .then((result) => {
            cy.log('.wp-env.json:', result.stdout.trim());

            // List wp-env files
            return cy.exec('ls -la ~/.wp-env* 2>/dev/null || echo "No wp-env state files"', {
                failOnNonZeroExit: false
            });
        })
        .then((result) => {
            cy.log('wp-env state files:', result.stdout);
        });
}

/**
 * Diagnostic: Test wp nf-e2e command availability with detailed output
 * @returns {Cypress.Chainable}
 */
export function testNfE2eCommand() {
    cy.log('🔍 Testing wp nf-e2e command...');

    return cy.exec(precli + 'wp nf-e2e --version', {
        failOnNonZeroExit: false,
        env: {
            ...process.env,
            NODE_TLS_REJECT_UNAUTHORIZED: '0'
        }
    }).then((result) => {
        if (result.code === 0) {
            cy.log('✅ wp nf-e2e command available');
            cy.log('Version:', result.stdout);
        } else {
            cy.log('❌ wp nf-e2e command not available');
            cy.log('Exit code:', result.code);
            cy.log('Stderr:', result.stderr);

            // Check plugin status
            return cy.exec(precli + 'wp plugin list --format=json', {
                env: {
                    ...process.env,
                    NODE_TLS_REJECT_UNAUTHORIZED: '0'
                }
            }).then((pluginResult) => {
                const plugins = JSON.parse(pluginResult.stdout);
                const e2ePlugin = plugins.find(p =>
                    p.name === 'nf-e2e-data-generator' ||
                    p.name === 'failure-reproduction-plugin'
                );

                if (e2ePlugin) {
                    cy.log('NF E2E Data Generator status:', e2ePlugin.status);
                    cy.log('Plugin details:', e2ePlugin);
                } else {
                    cy.log('❌ nf-e2e-data-generator not found');
                    cy.log('Available plugins:', plugins.map(p => p.name));
                }
            });
        }
    });
}

/**
 * Diagnostic: Full system check
 * Runs all diagnostic checks in sequence
 * @returns {Cypress.Chainable}
 */
export function runFullDiagnostics() {
    cy.log('🔬 Running full wp-env diagnostics...');
    cy.log('================================');

    checkWpEnvAccess();
    checkDockerContainers();
    checkWpEnvState();
    testNfE2eCommand();

    cy.log('================================');
    cy.log('✅ Diagnostics complete');
}

/**
 * Improved exec wrapper with better error handling
 * Use this instead of cy.exec() for wp-env commands
 *
 * @param {string} command - The command to execute
 * @param {object} options - Cypress exec options
 * @returns {Cypress.Chainable}
 */
export function wpEnvExec(command, options = {}) {
    const defaultOptions = {
        failOnNonZeroExit: false,
        timeout: 60000,
        env: {
            ...process.env,  // Inherit PATH and all env vars
            NODE_TLS_REJECT_UNAUTHORIZED: '0',
            ...options.env  // Allow override
        }
    };

    const mergedOptions = { ...defaultOptions, ...options };

    return cy.exec(command, mergedOptions)
        .then((result) => {
            // Log detailed error information
            if (result.code !== 0) {
                cy.log('❌ Command failed:', command);
                cy.log('Exit code:', result.code);
                cy.log('Stdout:', result.stdout);
                cy.log('Stderr:', result.stderr);

                // Check for common error patterns
                if (result.stderr.includes('command not found') || result.stderr.includes('ENOENT')) {
                    cy.log('💡 Tip: wp-env might not be in PATH. Check installation.');
                } else if (result.stderr.includes('TLS')) {
                    cy.log('💡 Tip: TLS certificate issue. Ensure NODE_TLS_REJECT_UNAUTHORIZED=0');
                } else if (result.stderr.includes('Docker')) {
                    cy.log('💡 Tip: Docker might not be running or accessible.');
                }

                // Only throw if explicitly requested
                if (options.failOnNonZeroExit) {
                    throw new Error(`Command failed with exit code ${result.code}`);
                }
            }

            return result;
        });
}

/**
 * Retry a wp-env command with exponential backoff
 *
 * @param {string} command - The command to execute
 * @param {object} options - Options including maxRetries, initialDelay
 * @returns {Cypress.Chainable}
 */
export function wpEnvExecWithRetry(command, options = {}) {
    const {
        maxRetries = 3,
        initialDelay = 1000,
        backoffMultiplier = 2,
        ...execOptions
    } = options;

    let attempt = 0;
    let delay = initialDelay;

    function tryExec() {
        attempt++;
        cy.log(`Attempt ${attempt}/${maxRetries}: ${command}`);

        return wpEnvExec(command, execOptions)
            .then((result) => {
                if (result.code !== 0 && attempt < maxRetries) {
                    cy.log(`Retry in ${delay}ms...`);
                    cy.wait(delay);
                    delay *= backoffMultiplier;
                    return tryExec();
                }
                return result;
            });
    }

    return tryExec();
}
