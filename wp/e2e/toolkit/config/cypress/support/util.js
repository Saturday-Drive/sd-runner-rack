/**
 * Get data
 * @type {any}
 */
const site = Cypress.env( 'wp_site' ),
pluginSlug = Cypress.env( 'pluginSlug ' ),
{ url, user, pass } = site;

export { url, user, pass, pluginSlug };

export const pluginUrl = ( slug ) => {
 return `/wp-admin/admin.php?page=${ slug }`;
}

export const deleteAllsubs = () => {
 cy.get( '.nf-submissions-actions > .components-base-control select' ).select("trash");
 cy.get(".components-modal__frame.nf-modal").should('be.visible');
 cy.get(".components-modal__frame.nf-modal .components-modal__content").contains("This action will delete submissions ");
 cy.get(".components-modal__frame.nf-modal .components-modal__content button").contains('Delete').click({force: true});
 cy.get('table.nf-submissions-table tbody#the-list > tr.no-items').should('be.visible');
}

/**
* Typical element selectors
*/
export const CF_form_element =
 "#caldera-forms-admin-page-left .form-panel-wrap table tbody tr.form_entry_row:first-child ";
export const converter_span = ".export-to-nf ";
export const converter_button = ".cf-converter-modal-action ";
export const converter_modal = ".cf-converter-modal ";
export const converter_action_buttons = ".cf-converter-buttons ";

/**
* Login to the site
*
* @since unknown
*/
export const login = () => {
 cy.visit(url + "/wp-login.php");
 cy.wait(250);
 cy.get("#user_login").clear().type(user);
 cy.get("#user_pass").clear().type(pass);
 cy.get("#wp-submit").click();
};

/**
* Activate a plugin
* @param {string} pluginSlug
*/
export const activatePlugin = (pluginSlug) => {
 cy.visit(url + "/wp-admin/plugins.php");
 const selector = 'tr[data-slug="' + pluginSlug + '"] .activate a';
 if (Cypress.$(selector).length > 0) {
   cy.get(selector).click();
 }
 cy.log("Activating " + pluginSlug);
};

/**
 * Visit the WordPress plugins page
 */
export const visitPluginsPage = () => {
  cy.visit(`${url}/wp-admin/plugins.php`);
};

/**
 * Deactivate a plugin via the WordPress plugins page UI
 * Throws error if plugin is not active (deactivate link not found)
 * @param {string} pluginSlug - Plugin slug (e.g., "ninja-forms")
 */
export const deactivatePlugin = (pluginSlug) => {
  const selector = `tr[data-slug="${pluginSlug}"] .deactivate a`;
  cy.get(selector).should("exist").then(($link) => {
    if (!$link.length) {
      throw new Error(`Cannot deactivate ${pluginSlug}: plugin is not active or not installed`);
    }
    cy.log(`Deactivating ${pluginSlug}`);
    cy.get(selector).click();
  });
};

/**
 * Get the WordPress plugins table element
 * Returns chainable Cypress element for flexible assertions
 * @returns {Cypress.Chainable} - The plugins table element
 */
export const getPluginsTable = () => {
  return cy.get(".wp-list-table.plugins");
};

/**
* Edit a form given a form Id
*
* @param {int} formId
*/
export const editFormById = (formId) => {
 cy.visit(`${url}/wp-admin/admin.php?page=ninja-forms&form_id=` + formId);
};

/**
* In form editor, go to Display Settings on Advanced tab
*/
export const goToDisplaySettings = () => {
 goToAdvancedTab();
 cy.get(".nf-setting-wrap.display").click({force: true});
};

/**
* In form editor, click Advanced tab
*/
export const goToAdvancedTab = () => {
 cy.get('.nf-app-menu a[title="Advanced"]').click({force: true});
};

/**
* Got to the Licenses tab
*/
export const goToLicensesTab = () => {
 visitAdminPageBySlug('nf-settings&tab=licenses');
};

/**
* Set the form title
* @param {string} formTitle
*/
export const setFormTitle = (formTitle) => {
 goToDisplaySettings();
 textboxValueById("title", formTitle);
 buttonClickByTitle("Done", true);
};

/**
*Publish form, with 'add submit button?' verification
*/
export const publishFormWithVerify = () => {
 buttonClickByTitle("Publish", true);
 // Verfication button for adding submit field
 cy.get("a.nf-button.primary.nf-close-drawer.publish").click({force: true});
}; 

/**
* Type new textbox value into input of given Id
*
* @param {string} elementId
* @param {string} newTextboxValue
*/
export const textboxValueById = (elementId, newTextboxValue) => {
 cy.get("input#" + elementId)
   .clear({force: true})
   .type(newTextboxValue, {force: true});
};
/**
* Type new textbox value into input of given name
*
* @param {string} elementName
* @param {string} newTextboxValue
*/
export const textboxValueByName = (elementName, newTextboxValue) => {
 cy.get("input[name='" + elementName+"']")
   .clear()
   .type(newTextboxValue);
};

/**
* Activates a license
* 
* @param {string} licenseSlug 
* @param {string} licenseKey 
*/
export const activateLicense = (licenseSlug, licenseKey)=>{
  goToLicensesTab();
  cy.get("input[value='"+licenseSlug+"'] + input[name='ninja_forms_license[key]']").clear().type(licenseKey);
  cy.get("input[value='"+licenseSlug+"'] ~ button[name='ninja_forms_license[action]']").click();
};
export const activateLicenseBySibling = (licenseSlug, licenseKey) => {
  goToLicensesTab();
  cy.get('input[value="'+licenseSlug+'"]').siblings('input[name="ninja_forms_license[key]"]')
  .clear()
  .type(licenseKey);
  cy.get('input[value="'+licenseSlug+'"]').siblings('button[name="ninja_forms_license[action]"]').click();
};

/**
* Click a button with a given title
*
* @param {string} buttonTitle
*/
export const buttonClickByTitle = (buttonTitle, isForce = false) => {
 cy.get('a[title="' + buttonTitle + '"]').click({force: isForce});
};

/**
* Click a button with a given data type
*
* Used on Emails and Actions tab, perhaps elsewhere also
* @param {string} buttonDataType
*/
export const buttonClickByDataType = (buttonDataType) => {
 cy.get('a[data-type="' + buttonDataType + '"]').click();
};

/**
* Visit a page slug
*
* @param {string} pageSlug
*/
export const visitPageBySlug = (pageSlug) => {
 cy.visit(`${url}/${pageSlug}`);
};

/**
* Visit an admin page of a given slug
*
* @param {string} pageSlug
*/
export const visitAdminPageBySlug = (pageSlug) => {
 cy.visit(adminPageUrl(pageSlug));
};

/**
* Save settings when on NF Settings page
*/
export const saveNfSettings = () => {
 cy.get("input[value = 'Save Settings']").click();
};

/**
* Return full WP URL for a given admin page
* @param {string} pluginSlug
* @returns
*/
export function adminPageUrl(pluginSlug) {
 return `${url}/wp-admin/admin.php?page=${pluginSlug}`;
}

/**
 * Rename a downloaded file for downstream use
 *
 * Copies a file from the cypress/downloads folder to a new name.
 * Useful for giving exported files meaningful names for later verification.
 *
 * @param {string} sourceFilename - Original filename (e.g., "nf-subs-56.csv")
 * @param {string} destFilename - New filename (e.g., "0370-400-export-1.csv")
 */
export const renameDownloadedFile = (sourceFilename, destFilename) => {
  const downloadsPath = "cypress/downloads";
  cy.readFile(`${downloadsPath}/${sourceFilename}`).then((content) => {
    cy.writeFile(`${downloadsPath}/${destFilename}`, content);
  });
};

/**
 * Parse CSV content into an array of objects
 *
 * @param {string} csvContent - Raw CSV string
 * @returns {object} - { headers: string[], rows: object[] }
 */
export const parseCSV = (csvContent) => {
  const lines = csvContent.trim().split("\n");
  const headers = parseCSVLine(lines[0]);
  const rows = lines.slice(1).map((line) => {
    const values = parseCSVLine(line);
    const row = {};
    headers.forEach((header, index) => {
      row[header] = values[index] || "";
    });
    return row;
  });
  return { headers, rows };
};

/**
 * Parse a single CSV line handling quoted values
 *
 * @param {string} line - Single CSV line
 * @returns {string[]} - Array of values
 */
const parseCSVLine = (line) => {
  const values = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === "," && !inQuotes) {
      values.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  values.push(current.trim());
  return values;
};

/**
 * Compare two CSV files, ignoring specified columns
 *
 * Reads both files, parses them, and compares headers and row values.
 * Use ignoreColumns to skip dynamic data like IDs and dates.
 *
 * @param {string} actualPath - Path to the actual/downloaded CSV
 * @param {string} expectedPath - Path to the expected/master CSV (fixture)
 * @param {string[]} ignoreColumns - Column names to ignore (e.g., ["#", "Date Submitted"])
 * @returns {Cypress.Chainable} - Chainable that resolves to comparison result
 */
export const compareCSVFiles = (actualPath, expectedPath, ignoreColumns = []) => {
  return cy.readFile(actualPath).then((actualContent) => {
    return cy.fixture(expectedPath).then((expectedContent) => {
      const actual = parseCSV(actualContent);
      const expected = parseCSV(expectedContent);

      // Compare headers
      expect(actual.headers, "CSV headers should match").to.deep.equal(expected.headers);

      // Compare row count
      expect(actual.rows.length, "CSV row count should match").to.equal(expected.rows.length);

      // Compare each row, ignoring specified columns
      actual.rows.forEach((actualRow, rowIndex) => {
        const expectedRow = expected.rows[rowIndex];
        actual.headers.forEach((header) => {
          if (!ignoreColumns.includes(header)) {
            expect(
              actualRow[header],
              `Row ${rowIndex + 1}, column "${header}" should match`
            ).to.equal(expectedRow[header]);
          }
        });
      });

      return { actual, expected, match: true };
    });
  });
};
