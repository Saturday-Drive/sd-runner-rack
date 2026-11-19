// ***********************************************
// This example commands.js shows you how to
// create various custom commands and overwrite
// existing commands.
//
// For more comprehensive examples of custom
// commands please read more here:
// https://on.cypress.io/custom-commands
// ***********************************************
//
//
// -- This is a parent command --
// Cypress.Commands.add("login", (email, password) => { ... })
//
//
// -- This is a child command --
// Cypress.Commands.add("drag", { prevSubject: 'element'}, (subject, options) => { ... })
//
//
// -- This is a dual command --
// Cypress.Commands.add("dismiss", { prevSubject: 'optional'}, (subject, options) => { ... })
//
//
// -- This is will overwrite an existing command --
// Cypress.Commands.overwrite("visit", (originalFn, url, options) => { ... })

import "cypress-real-events";
import "cypress-iframe";
import { pluginUrl } from './util';

const precli = Cypress.env("precli"),
githubApiUrl = Cypress.env("githubApiUrl"),
github_token = Cypress.env("GITHUB_TOKEN"),
absolutePath = Cypress.env("absolutePath"),
pluginSlug = Cypress.env("pluginSlug"),
currentRepo = Cypress.env("currentRepo");

/**
 * Build a WP-CLI command with proper precli handling
 * Handles both wp-env and external environments (Valet, Lando, etc.)
 *
 * precli formats supported:
 * - 'wp-env run cli ' -> becomes 'wp-env run cli wp <command>'
 * - 'lando ' -> becomes 'lando wp <command>'
 * - 'valet ' -> becomes 'valet wp <command>'
 * - 'ddev ' -> becomes 'ddev wp <command>'
 * - '' or 'wp ' -> becomes 'wp <command>'
 * - 'lando wp ' -> becomes 'lando wp <command>' (handles user including wp)
 * - 'valet wp ' -> becomes 'valet wp <command>' (handles user including wp)
 *
 * @param {string} wpCommand - The WP-CLI command without 'wp' prefix (e.g., 'nf-e2e generate')
 * @returns {string} Full command string
 */
function buildWpCommand(wpCommand) {
  const trimmedPrecli = precli.trim();

  // If precli already ends with 'wp', don't add another 'wp'
  if (trimmedPrecli.endsWith(' wp') || trimmedPrecli === 'wp') {
    return `${trimmedPrecli} ${wpCommand}`;
  }

  // If precli is empty or just whitespace, use 'wp' directly
  if (!trimmedPrecli) {
    return `wp ${wpCommand}`;
  }

  // Standard case: precli is a prefix, add 'wp' before the command
  return `${trimmedPrecli} wp ${wpCommand}`;
}

/**
 * ===================================================
 * TEST DATA GENERATOR COMMANDS
 * ===================================================
 * These commands integrate with test data generator plugins to create
 * forms, submissions, and test data for E2E tests.
 *
 * Supports two plugins:
 * - nf-e2e-data-generator (new, lightweight) - uses 'nf-e2e' WP-CLI command
 * - Failure-Reproduction-Plugin (legacy) - uses 'nf-data' WP-CLI command
 *
 * Test data is fetched from: https://github.com/Saturday-Drive/nf-e2e-test-data
 */

// Track which data generator is available
let dataGeneratorType = null; // 'nf-e2e' | 'nf-data' | null

/**
 * Detect which data generator plugin is installed
 * @returns {Cypress.Chainable<string>} 'nf-e2e', 'nf-data', or throws error
 */
function detectDataGenerator() {
    if (dataGeneratorType) {
        return cy.wrap(dataGeneratorType);
    }

    // Try nf-e2e first (new plugin)
    return cy.exec(buildWpCommand('nf-e2e --version'), {
        failOnNonZeroExit: false,
        timeout: 10000,
        env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
    }).then((result) => {
        if (result.code === 0) {
            dataGeneratorType = 'nf-e2e';
            cy.log('✓ Using nf-e2e-data-generator plugin');
            return cy.wrap('nf-e2e');
        }

        // Try nf-data (legacy FRP plugin)
        return cy.exec(buildWpCommand('nf-data --version'), {
            failOnNonZeroExit: false,
            timeout: 10000,
            env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
        }).then((result2) => {
            if (result2.code === 0) {
                dataGeneratorType = 'nf-data';
                cy.log('✓ Using Failure-Reproduction-Plugin (legacy)');
                return cy.wrap('nf-data');
            }

            // Neither available
            throw new Error('No data generator plugin found. Install nf-e2e-data-generator or Failure-Reproduction-Plugin.');
        });
    });
}

/**
 * Ensure test data generator command is available
 * Supports both nf-e2e-data-generator and Failure-Reproduction-Plugin
 *
 * @example
 * cy.ensureDataGeneratorCommand();
 */
Cypress.Commands.add('ensureDataGeneratorCommand', () => {
    return detectDataGenerator().then((type) => {
        // Command is available, return the type
        return cy.wrap(type);
    });
});

// Legacy alias for backwards compatibility
Cypress.Commands.add('ensureNfDataCommand', () => {
    return cy.ensureDataGeneratorCommand();
});

// New alias
Cypress.Commands.add('ensureNfE2eCommand', () => {
    return cy.ensureDataGeneratorCommand();
});

/**
 * Generate test data for an entire collection
 * Creates all forms, submissions, and supporting data for a test collection
 *
 * @param {string} collection - Collection ID (e.g., 'ninja-forms', 'post-creation', 'stripe')
 *
 * @example
 * // Generate all test data for post-creation collection
 * cy.generateTestData('post-creation');
 *
 * @example
 * // Generate ninja forms core test data
 * cy.generateTestData('ninja-forms');
 */
Cypress.Commands.add('generateTestData', (collection = 'ninja-forms') => {
    cy.log(`Generating test data for collection: ${collection}`);

    // Detect and use the appropriate plugin
    return detectDataGenerator().then((type) => {
        const generateCommand = buildWpCommand(`${type} generate ${collection}`);
        const pluginName = type === 'nf-e2e' ? 'nf-e2e-data-generator' : 'Failure-Reproduction-Plugin';

        return cy.exec(generateCommand, {
            failOnNonZeroExit: false,
            timeout: 120000,
            env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
        }).then((result) => {
            if (result.code !== 0) {
                cy.log('First attempt failed, trying with plugin reload...');

                // Try to reload the plugin and retry
                return cy.exec(buildWpCommand(`plugin deactivate ${pluginName}`), { failOnNonZeroExit: false })
                    .then(() => cy.exec(buildWpCommand(`plugin activate ${pluginName}`), { failOnNonZeroExit: false }))
                    .then(() => cy.exec(buildWpCommand('eval "do_action(\'plugins_loaded\');"'), { failOnNonZeroExit: false }))
                    .then(() => {
                        // Retry the command
                        return cy.exec(generateCommand, {
                            timeout: 120000,
                            env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
                        });
                    });
            }

            cy.log(`✓ Test data generated for ${collection}`);
            return result;
        });
    });
});

/**
 * Generate a single test fixture from a collection
 * Creates one form and its submissions from the collection
 *
 * @param {string} collection - Collection ID (e.g., 'post-creation')
 * @param {string} testId - Test fixture filename (with or without .json extension)
 *
 * @example
 * // Generate single test case
 * cy.generateSingleTest('post-creation', '97-post-creation');
 *
 * @example
 * // With .json extension
 * cy.generateSingleTest('pdf-submissions', 'date-in-header.json');
 */
Cypress.Commands.add('generateSingleTest', (collection, testId) => {
    cy.log(`Generating single test: ${collection}/${testId}`);

    // Remove .json extension if present
    const cleanTestId = testId.replace(/\.json$/, '');

    return detectDataGenerator().then((type) => {
        const generateCommand = buildWpCommand(`${type} generate_data ${collection} ${cleanTestId}`);

        return cy.exec(generateCommand, {
            timeout: 60000,
            env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
        }).then((result) => {
            cy.log(`✓ Test fixture generated: ${collection}/${cleanTestId}`);
            return result;
        });
    });
});

/**
 * Create form and submissions via HTTP
 * Alternative method using URL parameters instead of WP-CLI
 *
 * @param {string} collection - Collection ID
 * @param {string} testId - Test fixture ID
 *
 * @example
 * cy.createFormFromFixture('post-creation', 'multiple-csv-headers');
 */
Cypress.Commands.add('createFormFromFixture', (collection, testId) => {
    cy.log(`Creating form from fixture via HTTP: ${collection}/${testId}`);

    return cy.visit(`/?nf-fr=upload&collection=${collection}&test=${testId}`, {
        timeout: 30000
    }).then(() => {
        cy.log(`✓ Form created from fixture: ${collection}/${testId}`);
    });
});

/**
 * Clean up all Ninja Forms forms and submissions
 * Useful for beforeEach hooks to ensure clean test state
 *
 * @example
 * beforeEach(() => {
 *   cy.cleanupForms();
 * });
 */
Cypress.Commands.add('cleanupForms', () => {
    cy.log('Cleaning up all forms and submissions...');

    // Build commands that work with both wp-env and external environments
    const listSubsCmd = buildWpCommand('post list --post_type=nf_sub --format=ids');
    const listFormsCmd = buildWpCommand('post list --post_type=nf_form --format=ids');
    const listPagesCmd = buildWpCommand('post list --post_type=page --post_status=publish --format=ids');

    // Delete all submissions
    cy.exec(`${listSubsCmd} | xargs -r ${buildWpCommand('post delete')} --force`, {
        failOnNonZeroExit: false,
        timeout: 30000,
        env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
    });

    // Delete all forms
    cy.exec(`${listFormsCmd} | xargs -r ${buildWpCommand('post delete')} --force`, {
        failOnNonZeroExit: false,
        timeout: 30000,
        env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
    });

    // Delete auto-generated pages (created by data generator)
    cy.exec(`${listPagesCmd} | xargs -r ${buildWpCommand('post delete')} --force`, {
        failOnNonZeroExit: false,
        timeout: 30000,
        env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
    }).then(() => {
        cy.log('✓ All forms, submissions, and pages cleaned up');
    });
});

/**
 * Clean up submissions only (keep forms)
 * Useful when you want to test form submission multiple times
 *
 * @example
 * cy.cleanupSubmissions();
 */
Cypress.Commands.add('cleanupSubmissions', () => {
    cy.log('Cleaning up submissions only...');

    const listSubsCmd = buildWpCommand('post list --post_type=nf_sub --format=ids');

    cy.exec(`${listSubsCmd} | xargs -r ${buildWpCommand('post delete')} --force`, {
        failOnNonZeroExit: false,
        timeout: 30000,
        env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
    }).then(() => {
        cy.log('✓ All submissions cleaned up');
    });
});

/**
 * Get the form ID by test fixture name
 * Data generator creates pages with titles matching test fixture names
 *
 * @param {string} testName - Test fixture name (without extension)
 * @returns {Cypress.Chainable<number>} Form ID
 *
 * @example
 * cy.getFormIdByTestName('97-post-creation').then((formId) => {
 *   cy.log(`Form ID: ${formId}`);
 * });
 */
Cypress.Commands.add('getFormIdByTestName', (testName) => {
    // Remove .json extension if present
    const cleanTestName = testName.replace(/\.json$/, '');

    return cy.exec(buildWpCommand(`post list --post_type=page --title="${cleanTestName}" --field=post_content --format=csv`), {
        timeout: 10000,
        env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
    }).then((result) => {
        // Extract form ID from shortcode [ninja_form id=123]
        const match = result.stdout.match(/\[ninja_form id=(\d+)\]/);
        if (match && match[1]) {
            const formId = parseInt(match[1], 10);
            cy.log(`✓ Found form ID ${formId} for test: ${cleanTestName}`);
            return cy.wrap(formId);
        }
        throw new Error(`Could not find form for test: ${cleanTestName}`);
    });
});

/**
 * Visit the auto-generated page for a test fixture
 * Data generator creates pages with URLs matching test names
 *
 * @param {string} testName - Test fixture name (becomes the page slug)
 *
 * @example
 * cy.visitTestPage('97-post-creation');
 */
Cypress.Commands.add('visitTestPage', (testName) => {
    const cleanTestName = testName.replace(/\.json$/, '').toLowerCase();
    cy.log(`Visiting test page: /${cleanTestName}`);

    return cy.visit(`/${cleanTestName}`, {
        timeout: 30000,
        failOnStatusCode: false
    }).then(() => {
        // Verify the form exists on the page
        cy.get('.nf-form-cont', { timeout: 10000 }).should('exist');
        cy.log(`✓ Test page loaded: ${cleanTestName}`);
    });
});

/**
 * Install add-ons from their latest Github Release
 *
 * @param string repoName slugged name of the repository
 */
Cypress.Commands.add('installAddon', ( repoName ) => {

    //Get latest release via Github APi
    cy.request({
        method: 'GET',
        url: githubApiUrl + repoName + "/releases/latest",
        auth: {
            bearer: github_token
        }
    }).then( (resp) => {
        //Extract the asset file corresponding to the add-on release
        let assetURL;
        resp.body.assets.forEach((asset) => {
            if(asset.name.startsWith(repoName) ){
                assetURL = asset.url;
            }
        });
        //Write the asset as a ZIP file locally
        // the Accept: 'application/octet-stream' header says we want the file to be returned, otherwise the API returns json information
        cy.request( {
            method: 'GET',
            url: assetURL,
            auth: {
                bearer: github_token
            },
            headers: {
                Accept: 'application/octet-stream'
            },
            encoding: 'binary'
        } ).then((response) => {
            //Write the file locally, the path is relative in the cypress context
            cy.writeFile('cypress/fixtures/add-ons/' + repoName + '.zip', response.body, 'binary' );
            //Install and activate the ZIP as a WP plugin. We switch to an absolute path in the command as we are in the wp-env context
            cy.exec(
                buildWpCommand(`plugin install ${absolutePath}${currentRepo}/cypress/fixtures/add-ons/${repoName}.zip --force`),
                { env: {"NODE_TLS_REJECT_UNAUTHORIZED": 1 } }
            ).then( (result) => {
                if (result.code) {
                    throw new Error(`Execution of WP-CLI failed
                    Exit code: ${result.code}
                    Stdout:\n${result.stdout}
                    Stderr:\n${result.stderr}`);
                }
            });
            //cy.exec(buildWpCommand(`plugin activate ${repoName}`), { env: { NODE_TLS_REJECT_UNAUTHORIZED: 1 } });
        });
    });

});

Cypress.Commands.add('login', ( user, pass) => {
    cy.visit( '/wp-login.php' );
	cy.get( '#user_login' ).clear().type( user );
	cy.get( '#user_pass' ).clear().type( pass );
	cy.get( '#wp-submit' ).click();
});

Cypress.Commands.add( 'activatePlugin', ( pluginSlug ) => {

    cy.visit( '/wp-admin/plugins.php' );

	const selector = 'tr[data-slug="' + pluginSlug + '"] .activate a';
	if ( Cypress.$( selector ).length > 0 ) {
		cy.get( selector ).click();
	}
});

Cypress.Commands.add('visitPluginPage', ( pluginSlug ) => {

    cy.visit( pluginUrl( pluginSlug ) );

});

Cypress.Commands.add('visitPostEditPage', ( postID ) => {

    cy.visit( "/wp-admin/post.php?post=" + postID + "&action=edit" );

});

Cypress.Commands.add('visitSubmissionsPage', ( formID, options = {} ) => {
	const { waitForData = true } = options;

	let link = "/wp-admin/admin.php?page=nf-submissions";
	if( typeof formID !== "undefined" && formID.length > 0){
		link = link.concat("&form_id="+formID);
	}

	if (waitForData && formID) {
		cy.intercept('GET', '**/ninja-forms-submissions/submissions/get*').as('submissionsLoad');
	}

	cy.visit( link );

	if (waitForData && formID) {
		cy.wait('@submissionsLoad', { timeout: 15000 });
		cy.get('.nf-submissions-table tbody#the-list', { timeout: 10000 }).should('exist');
	}
});

Cypress.Commands.add('visitSubmissionsPageByFormName', ( formName ) => {

	cy.intercept("/wp-admin/admin-ajax.php?action=nf_forms*").as("formsRequest");
	cy.intercept("/wp-admin/admin.php?page=nf-submissions*").as("submissionsPageRequest");

	cy.visit( pluginUrl( "ninja-forms" ) );

	cy.wait('@formsRequest').its('response.statusCode').should('eq', 200);

	cy.get(".forms-collection > tr")
		.contains(formName)
		.parents("tr")
		.then((el) => {
			cy.get(el).invoke("addClass", "show-actions");
			cy.get(el).contains("View Submissions").invoke('removeAttr', 'target').click();
		});

	cy.wait('@submissionsPageRequest').its('response.statusCode').should('eq', 200);
});

Cypress.Commands.add('visitSubmissionsPageByFormID', ( formID ) => {

	cy.intercept("/wp-admin/admin-ajax.php?action=nf_forms*").as("formsRequest");
	cy.intercept("/wp-admin/admin.php?page=nf-submissions*").as("submissionsPageRequest");

	cy.visit( pluginUrl( "ninja-forms" ) );

	cy.wait('@formsRequest').its('response.statusCode').should('eq', 200);

	cy.get(".forms-collection > tr")
		.contains("[ninja_form id=" + formID + "]")
		.parents("tr")
		.then((el) => {
			cy.get(el).invoke("addClass", "show-actions");
			cy.get(el).contains("View Submissions").invoke('removeAttr', 'target').click();
		});

	cy.wait('@submissionsPageRequest').its('response.statusCode').should('eq', 200);
});

//Use for Modals that can appear only once
Cypress.Commands.add("clearModal", (selector, timeout = 1000, attempts = 0) => {
    if (attempts > (timeout / 100)) {
        return;
    }
    if (!Cypress.$(selector).length)  {
        cy.wait(100);
        cy.clearModal(selector, timeout, ++attempts);
    } else {
        Cypress.$(selector).click();
    }
});

/**
 * Create a page with a Ninja Forms Submissions Table block
 * Used for testing the submissions table block functionality
 *
 * @param {string} slug - Page slug (e.g., 'test-page-with-submissions-table')
 * @param {number} formId - Form ID to display in the submissions table
 * @param {string} title - Page title (optional, defaults to slug)
 *
 * @example
 * cy.createSubmissionsTablePage('test-submissions', 1);
 */
Cypress.Commands.add('createSubmissionsTablePage', (slug, formId, title = null) => {
    const pageTitle = title || slug.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
    const blockContent = `<!-- wp:ninja-forms/submissions-table {"formID":${formId}} /-->`;

    cy.log(`Creating submissions table page: ${slug} for form ${formId}`);

    const createCommand = buildWpCommand(
        `post create --post_type=page --post_title="${pageTitle}" --post_name="${slug}" --post_status=publish --post_content='${blockContent}'`
    );

    return cy.exec(createCommand, {
        timeout: 30000,
        env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
    }).then((result) => {
        if (result.code === 0) {
            cy.log(`✓ Submissions table page created: /${slug}`);
            // Extract post ID from output
            const match = result.stdout.match(/Created post (\d+)/);
            if (match) {
                return cy.wrap(parseInt(match[1], 10));
            }
        }
        return cy.wrap(null);
    });
});

/**
 * Get form ID by form key
 * Forms can have a 'key' setting that uniquely identifies them
 *
 * @param {string} formKey - The form's key setting value
 * @returns {Cypress.Chainable<number>} Form ID
 *
 * @example
 * cy.getFormIdByKey('my_contact_form').then((formId) => {
 *   cy.log(`Form ID: ${formId}`);
 * });
 */
Cypress.Commands.add('getFormIdByKey', (formKey) => {
    cy.log(`Looking up form by key: ${formKey}`);

    return cy.request('/wp-json/nf/v1/forms').then((response) => {
        expect(response.status).to.eq(200);

        const form = response.body.find(f => f.settings && f.settings.key === formKey);

        if (form) {
            const formId = parseInt(form.id, 10);
            cy.log(`✓ Found form ID ${formId} for key: ${formKey}`);
            return cy.wrap(formId);
        }

        throw new Error(`Form with key '${formKey}' not found`);
    });
});

/**
 * Create a form with specific settings including a key
 * Useful for security tests that need forms with specific identifiers
 *
 * @param {string} formTitle - Form title
 * @param {string} formKey - Unique key for the form
 * @param {Array} fields - Array of field configurations (optional)
 * @returns {Cypress.Chainable<number>} Created form ID
 *
 * @example
 * cy.createFormWithKey('Contact Form', 'contact_form_key');
 */
Cypress.Commands.add('createFormWithKey', (formTitle, formKey, fields = []) => {
    cy.log(`Creating form with key: ${formKey}`);

    // Default fields if none provided
    const defaultFields = [
        { type: 'textbox', label: 'Name', key: 'name' },
        { type: 'email', label: 'Email', key: 'email' }
    ];

    const formFields = fields.length > 0 ? fields : defaultFields;

    // Create form via REST API
    return cy.request({
        method: 'POST',
        url: '/wp-json/nf/v1/forms',
        headers: {
            'X-WP-Nonce': Cypress.env('wpNonce')
        },
        body: {
            title: formTitle,
            settings: {
                key: formKey,
                title: formTitle
            },
            fields: formFields
        },
        failOnStatusCode: false
    }).then((response) => {
        if (response.status === 200 || response.status === 201) {
            const formId = parseInt(response.body.id || response.body.form_id, 10);
            cy.log(`✓ Created form ID ${formId} with key: ${formKey}`);
            return cy.wrap(formId);
        }

        // Fallback: Create via WP-CLI
        cy.log('REST API failed, trying WP-CLI...');

        const formJson = JSON.stringify({
            settings: { key: formKey, title: formTitle },
            fields: formFields.map((f, i) => ({
                id: i + 1,
                settings: { type: f.type, label: f.label, key: f.key }
            }))
        });

        const createCommand = buildWpCommand(
            `eval "\\$form = Ninja_Forms()->form()->get(); \\$form->update_settings(['key' => '${formKey}', 'title' => '${formTitle}']); \\$form->save(); echo \\$form->get_id();"`
        );

        return cy.exec(createCommand, {
            timeout: 30000,
            env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }
        }).then((result) => {
            const formId = parseInt(result.stdout.trim(), 10);
            cy.log(`✓ Created form ID ${formId} with key: ${formKey} (via WP-CLI)`);
            return cy.wrap(formId);
        });
    });
});
