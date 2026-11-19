import {
  adminPageUrl,
  visitAdminPageBySlug,
  visitPageBySlug,
  login,
  textboxValueById
} from "../support/util";

import {
  buttonClickByTitle
} from "./util-inputs";

const wp_site = Cypress.env("wp_site"),
{url} = wp_site;

/*
 * FORM EDITING COMMANDS
 **********/
/**
 * Create a new form
 */
export const createNewForm = () => {
  cy.intercept(url+'/wp-admin/admin.php?page=ninja-forms&form_id=new').as('createForm');
  visitAdminPageBySlug("ninja-forms&form_id=new");
  cy.wait("@createForm").its('response.statusCode').should('eq', 200);
  buttonClickByTitle("Done");
};

/**
 * Edit a form given a form Id
 *
 * @param {int} formId
 */
export const editFormById = (formId) => {
  visitAdminPageBySlug("ninja-forms&form_id=" + formId);
};

/**
 * Edit a form given a form Name
 *
 * @param {string} formName
 */
export const editFormByName = (formName) => {
  visitAdminPageBySlug("ninja-forms");
  cy.get(".nf-table-display span.title a").contains(formName).click({force: true});
};

/**
 * In form editor, go to Display Settings on Advanced tab
 */
export const goToDisplaySettings = () => {
  goToAdvancedTab();
  cy.get(".nf-setting-wrap.display").click({force:true});
};

/**
 * Preview a form given a form Id
 *
 * If not logged in, then log in and try again
 *
 * @param {int} formId
 */
export const previewFormById = (formId) => {
  visitPageBySlug("?nf_preview_form=" + formId);

  cy.get(".entry-content").then((entryContent) => {
    if (0 === entryContent.find("nf-form-title").length) {
      login();
      visitPageBySlug("?nf_preview_form=" + formId);
    }
  });
};

/**
 * Close any open drawer in the form editor
 * This ensures navigation between tabs works properly
 */
export const closeDrawerIfOpen = () => {
  cy.get('body').then($body => {
    // Support both drawer patterns for backward compatibility:
    // 1. Legacy: .nf-drawer.active (used by some add-ons/older code)
    // 2. Current: #nf-builder.nf-drawer-opened with #nf-drawer visible
    const legacyDrawerOpen = $body.find('.nf-drawer.active').length > 0;
    const currentDrawerOpen = $body.find('#nf-builder.nf-drawer-opened').length > 0;

    if (legacyDrawerOpen) {
      // Legacy pattern
      cy.get('.nf-drawer.active .nf-close-drawer, .nf-drawer.active a[title="Done"]').first().click({force: true});
      cy.get('.nf-drawer.active', { timeout: 5000 }).should('not.exist');
      cy.wait(300);
    } else if (currentDrawerOpen) {
      // Current pattern
      cy.get('#nf-drawer .nf-close-drawer, #nf-drawer a[title="Done"]').first().click({force: true});
      cy.get('#nf-builder.nf-drawer-opened', { timeout: 5000 }).should('not.exist');
      cy.wait(300);
    }
  });
};

/**
 * In form editor, click Fields tab
 */
export const goToFieldsTab = () => {
  // Close any open drawer first to ensure Fields tab is clickable
  closeDrawerIfOpen();

  // Click on Fields tab (force:true bypasses visibility checks)
  cy.get('.nf-app-menu a[title="Form Fields"]', { timeout: 15000 }).click({force: true});
};

/**
 * In form editor, click Advanced tab
 */
export const goToAdvancedTab = () => {
  cy.get('.nf-app-menu a[title="Advanced"]').click({force:true});
};

/**
 * In form editor, click Emails & Actions tab
 */
export const goToEmailsActionsTab = () => {
  cy.get('.nf-app-menu a[title="Emails & Actions"]').click({force: true});
};

export const buttonClickAddNewAction = () => {
  cy.get('#nf-app-sub-header a.nf-master-control[title="Add new action"]').click();
};

/**
 * Click to add an action to a form
 *
 * Used on Emails and Actions tab, perhaps elsewhere also
 * @param {string} buttonDataType
 */
export const buttonClickAddAction = (buttonDataType) => {
  // Wait for the drawer to be fully visible and click with force to handle overlay issues
  cy.get('div[data-type="' + buttonDataType + '"]').should('be.visible').click({force: true});
};

/**
 * Click to add an action
 *
 * Used on Emails and Actions tab, perhaps elsewhere also
 * @param {string} buttonDataType
 */
export const buttonClickByActionType = (buttonDataType) => {
  // Wait for the drawer to be fully visible and click with force to handle overlay issues
  cy.get('div[data-type="' + buttonDataType + '"]').should('be.visible').click({force: true});
};

/**
 * Open an existing action by its name
 * Finds the action in the Emails & Actions table and clicks to edit it
 *
 * @param {string} actionName - The name of the action to open (matches the Name column)
 */
export const openActionByName = (actionName) => {
  // Find the row where the Name column (2nd td) matches, then click the td to open
  cy.get('.nf-actions-table tbody tr')
    .find('td:nth-child(2)')
    .contains(actionName)
    .click({force: true});
};

/**
 * Open the merge tags panel in the drawer
 * Clicks the merge tags button in the rich text editor toolbar
 */
export const openMergeTags = () => {
  cy.get('#nf-drawer button.merge-tags').click({force: true});
};

/**
 * Set the form title
 * @param {string} formTitle
 */
export const setFormTitle = (formTitle) => {
  goToDisplaySettings();
  textboxValueById("title", formTitle);
  buttonClickByTitle("Done", true);
  // Wait for drawer to close after setting title
  cy.get('.nf-drawer.active', { timeout: 5000 }).should('not.exist');
  cy.wait(300);
};

/**
 *Publish form, with 'add submit button?' verification
 */
export const publishFormWithVerify = () => {
  buttonClickByTitle("Publish", true);
  // Verfication button for adding submit field
  cy.get("a.nf-button.primary.nf-close-drawer.publish").click({force: true});
}; 

/*
 * FORM SETTINGS PAGE COMMANDS
 **********/
/**
 * Go to the NF Settings page
 */
export const goToNfSettingsPage = () => {
  cy.visit(adminPageUrl("nf-settings"));
};

/**
 * Got to the Licenses tab
 */
export const goToLicensesTab = () => {
  visitAdminPageBySlug("nf-settings&tab=licenses");
};

/**
 * Enable `Developer Mode`
 */
export const enableDevMode = () => {
  goToNfSettingsPage();
  cy.scrollTo(0, 1100, {ensureScrollable: false});
  cy.get("input[type='checkbox'][name='ninja_forms[builder_dev_mode]']").check({force: true});
  saveNfSettings();
};

/**
 * Disable `Developer Mode`
 */
export const disableDevMode = () => {
  goToNfSettingsPage();
  cy.scrollTo(0, 1100, {ensureScrollable: false});
  cy.get("input[type='checkbox'][name='ninja_forms[builder_dev_mode]']").uncheck({force: true});
  saveNfSettings();
};

/**
 * Activates a license
 *
 * @param {string} licenseSlug
 * @param {string} licenseKey
 */
export const activateLicense = (licenseSlug, licenseKey) => {
  goToLicensesTab();
  cy.get("input[value='" + licenseSlug + "'] + input")
    .clear()
    .type(licenseKey);
  cy.get("input[value='" + licenseSlug + "'] ~ button").click();
};

/**
 * Save settings when on NF Settings page
 */
export const saveNfSettings = () => {
  cy.get("input[value='Save Settings']").click();
};

/**
 * Populate a form field with a submission value
 * 
 * @param {int} fieldId
 * @param {string} fieldValue
 * @param {string} altInput
 */
export const populateFormFieldById = (fieldId, fieldValue, altInput = "") => {
  let element = "input[id='nf-field-" + fieldId + "']";

  if ("" !== altInput) {
    if ("textarea" === altInput) {
      element = "textarea[id='nf-field-" + fieldId + "']";
    }
  }

  cy.get(element).clear().type(fieldValue);
};

/**
 * Clicks an input with the given value
 *
 * Intended for form submit button
 *
 * @param {string} altText
 */
export const submitForm = (altText = "") => {
  let buttonText = "Submit";

  if ("" !== altText) {
    buttonText = altText;
  }

  cy.get("input[value=" + buttonText + "]").click();
};

/**
 * Submit form and wait for the submission to be saved to database
 * Intercepts the AJAX submission request and waits for completion
 *
 * @param {string} altText - Alternative button text (default: "Submit")
 * @param {number} timeout - Timeout for submission to complete (default: 15000ms)
 */
export const submitFormAndWait = (altText = "", timeout = 15000) => {
  let buttonText = "Submit";

  if ("" !== altText) {
    buttonText = altText;
  }

  // Intercept the form submission AJAX request
  cy.intercept("POST", "**/admin-ajax.php").as("formSubmission");

  cy.get("input[value=" + buttonText + "]").click();

  // Wait for the submission request to complete
  cy.wait("@formSubmission", { timeout }).its("response.statusCode").should("eq", 200);
};

/**
 * Get the form response message element
 * @param {number} timeout - Timeout in milliseconds (default 10000)
 * @returns {Cypress.Chainable} - The response message element
 */
export const getResponseMessage = (timeout = 10000) => {
  return cy.get(".nf-response-msg", { timeout });
};

/**
 * Get a field value from the response message table by label
 *
 * Searches the success message tables for a field by its label and returns
 * the value cell. Works with both "All Fields Table" and "Fields Table".
 * Uses exact text matching to avoid partial matches (e.g., "Select" vs "Multi-Select").
 *
 * @param {string} labelText - The field label (e.g., "Single Line Text")
 * @returns {Cypress.Chainable} - The value cell element
 */
export const getResponseValueByLabel = (labelText) => {
  return cy.get(".nf-response-msg table td")
    .filter((index, el) => {
      return Cypress.$(el).text().trim() === labelText + ":";
    })
    .siblings("td");
};

/**
 * Get form ID by form title
 * Retrieves the form ID from a pre-installed form by searching for its title
 *
 * @param {string} formTitle - The exact title of the form to find
 * @returns {Cypress.Chainable<number>} Form ID
 */
export const getFormIdByTitle = (formTitle) => {
  return cy.visit(adminPageUrl("ninja-forms")).then(() => {
    return cy.get('.nf-table-display tbody tr').then($rows => {
      let foundId = null;
      $rows.each((index, row) => {
        const titleText = Cypress.$(row).find('span.title a').text().trim();
        if (titleText === formTitle) {
          const href = Cypress.$(row).find('span.title a').attr('href');
          const match = href.match(/form_id=(\d+)/);
          if (match) {
            foundId = parseInt(match[1], 10);
            return false; // Break the loop
          }
        }
      });
      if (!foundId) {
        throw new Error(`Form with title "${formTitle}" not found`);
      }
      return foundId;
    });
  });
};

/*
 * MERGE TAGS BOX COMMANDS
 **********/
/**
 * Get a list of all merge tag section names from the merge tags modal
 * The modal must already be open (use openMergeTags() first)
 *
 * @returns {Cypress.Chainable<string[]>} Array of section names (e.g., ["Fields", "WordPress", "Form", "Other", "Stripe"])
 */
export const getMergeTagSections = () => {
  return cy.get('#merge-tags-box .merge-tag-sections ul li').then($sections => {
    const sectionNames = [];
    $sections.each((index, section) => {
      sectionNames.push(Cypress.$(section).text().trim());
    });
    return sectionNames;
  });
};

/**
 * Click on a merge tag section by name to display its merge tags
 * The modal must already be open (use openMergeTags() first)
 *
 * @param {string} sectionName - The name of the section to click (e.g., "Stripe", "Fields", "WordPress")
 */
export const clickMergeTagSection = (sectionName) => {
  cy.get('#merge-tags-box .merge-tag-sections ul li')
    .contains(sectionName)
    .click({force: true});
};

/**
 * Get a list of all merge tags currently displayed in the merge tag list
 * Returns both the data-tag attribute value and the label text
 * The modal must already be open and a section selected
 *
 * @returns {Cypress.Chainable<Array<{tag: string, label: string}>>} Array of merge tag objects
 */
export const getMergeTagsInList = () => {
  return cy.get('#merge-tags-box .merge-tag-list ul li span').then($tags => {
    const mergeTags = [];
    $tags.each((index, tagElement) => {
      const $tag = Cypress.$(tagElement);
      const dataTag = $tag.attr('data-tag');
      // Get the label text (text content minus the small tag text)
      const fullText = $tag.text().trim();
      // The label is the text before the tag syntax (e.g., "Last 4 {stripe:last4}" -> "Last 4")
      const label = fullText.replace(dataTag, '').trim();
      mergeTags.push({
        tag: dataTag,
        label: label
      });
    });
    return mergeTags;
  });
};

/**
 * Verify that a specific merge tag exists in the current merge tag list
 * The modal must already be open and a section selected
 *
 * @param {string} expectedTag - The merge tag to look for (e.g., "{stripe:last4}")
 * @param {string} expectedLabel - Optional label to verify (e.g., "Last 4")
 */
export const verifyMergeTagExists = (expectedTag, expectedLabel = null) => {
  cy.get(`#merge-tags-box .merge-tag-list ul li span[data-tag="${expectedTag}"]`)
    .should('exist')
    .then($tag => {
      if (expectedLabel) {
        const fullText = $tag.text().trim();
        const label = fullText.replace(expectedTag, '').trim();
        expect(label).to.equal(expectedLabel);
      }
    });
};

/**
 * Verify that all expected merge tags exist in the current section
 * The modal must already be open and a section selected
 *
 * @param {Array<{tag: string, label: string}>} expectedTags - Array of expected merge tag objects
 */
export const verifyAllMergeTagsExist = (expectedTags) => {
  expectedTags.forEach(({tag, label}) => {
    verifyMergeTagExists(tag, label);
  });
};

/**
 * Click on a merge tag in the list to insert it into the editor
 * Can click by either the data-tag value or the label text
 * Will re-open the merge tags modal if it's not visible
 *
 * @param {string} identifier - Either the merge tag (e.g., "{stripe:subscriptionID}") or the label (e.g., "Subscription ID")
 * @param {string} section - Optional section name to click after re-opening (e.g., "Stripe")
 */
export const clickMergeTag = (identifier, section = null) => {
  // Check if the merge-tags-box is visible, if not re-open it
  cy.get('body').then($body => {
    const $mergeTagsBox = $body.find('#merge-tags-box');
    const isVisible = $mergeTagsBox.length > 0 && $mergeTagsBox.css('display') !== 'none';

    if (!isVisible) {
      // Re-open the merge tags modal
      cy.get('#nf-drawer button.merge-tags').click({force: true});
      // Wait for the modal to appear
      cy.get('#merge-tags-box').should('be.visible');

      // If a section was specified, click on it
      if (section) {
        cy.get('#merge-tags-box .merge-tag-sections ul li')
          .contains(section)
          .click({force: true});
      }
    }
  });

  // Now click on the merge tag
  // Check if identifier looks like a merge tag (starts with { and ends with })
  if (identifier.startsWith('{') && identifier.endsWith('}')) {
    // Click by data-tag attribute
    cy.get(`#merge-tags-box .merge-tag-list ul li span[data-tag="${identifier}"]`)
      .click({force: true});
  } else {
    // Click by label text - find the span that contains this label
    cy.get('#merge-tags-box .merge-tag-list ul li span')
      .contains(identifier)
      .click({force: true});
  }
};

/*
 * DASHBOARD AND ADMIN PAGE COMMANDS
 **********/
/**
 * Visit the Ninja Forms dashboard page
 */
export const visitNinjaFormsDashboard = () => {
  cy.visitPluginPage("ninja-forms");
};

/**
 * Get the Ninja Forms dashboard element
 * Returns chainable Cypress element for flexible assertions
 * @returns {Cypress.Chainable} - The dashboard element
 */
export const getNinjaFormsDashboard = () => {
  return cy.get("#ninja-forms-dashboard");
};

/**
 * Get the forms collection element
 * Returns chainable Cypress element for flexible assertions
 * @returns {Cypress.Chainable} - The forms collection element
 */
export const getFormsCollection = () => {
  return cy.get(".forms-collection");
};

/**
 * Dismiss the Ninja Forms opt-in modal if displayed
 */
export const dismissOptOut = () => {
  cy.clearModal("#optout");
};

/**
 * Visit the Ninja Forms Add-ons tab
 */
export const visitAddOnsTab = () => {
  cy.visitPluginPage("ninja-forms#add-ons");
};

/**
 * Get an add-on box element by add-on name from the Add-ons tab
 * Returns chainable Cypress element for flexible assertions
 * @param {string} addonName - Display name of the add-on (e.g., "Stripe", "Authorize.net")
 * @returns {Cypress.Chainable} - The add-on box element
 */
export const getAddOnBox = (addonName) => {
  return cy.get(".nf-extend.nf-box")
    .contains("h2", addonName)
    .closest(".nf-box");
};

/*
 * SUBMISSIONS PAGE COMMANDS
 **********/
/**
 * Visit the Ninja Forms Submissions page
 */
export const visitSubmissionsPage = () => {
  cy.visitPluginPage("nf-submissions");
};

/**
 * Get the page heading element (h1.wp-heading-inline)
 * Returns chainable Cypress element for flexible assertions
 * @returns {Cypress.Chainable} - The page heading element
 */
export const getPageHeading = () => {
  return cy.get("h1.wp-heading-inline");
};

/**
 * Get the form select dropdown on the Submissions page
 * Returns chainable Cypress element for flexible assertions
 * @returns {Cypress.Chainable} - The form select dropdown element
 */
export const getFormSelectDropdown = () => {
  return cy.get(".nf-submissions-select-form select");
};

/**
 * Select a form from the submissions page dropdown by form name
 * Finds the option containing the form name and selects it
 * Waits for the loading state to complete and submissions table to appear
 *
 * @param {string} formName - The form name to search for
 * @param {number} timeout - Timeout for table to load (default: 15000ms)
 */
export const selectFormByName = (formName, timeout = 15000) => {
  cy.get(".nf-submissions-select-form select option").contains(formName).then($option => {
    const value = $option.val();
    cy.get(".nf-submissions-select-form select").select(value.toString());
  });
  // Wait for submissions table to be visible (replaces "Loading Form" when ready)
  cy.get("table.nf-submissions-table", { timeout }).should("be.visible");
  // Wait for submissions table to have at least one data row
  cy.get("table.nf-submissions-table tbody tr", { timeout }).should("have.length.at.least", 1);
};

/**
 * Visit the submissions page for a specific form by name
 * Navigates directly to the submissions page URL with form_id parameter
 * This avoids issues with the form dropdown loading spinner
 *
 * @param {string} formName - The form name to find
 * @param {number} timeout - Timeout for table to load (default: 15000ms)
 */
export const visitSubmissionsPageForForm = (formName, timeout = 15000) => {
  // First visit the dashboard to get the form ID
  cy.visitPluginPage("ninja-forms");
  // Dismiss opt-in modal if present
  cy.clearModal("#optout");
  // Wait for forms table to load
  cy.get(".nf-table-display tbody tr", { timeout: 10000 }).should("have.length.at.least", 1);
  // Find the form row and extract the form ID from the link
  cy.get(".nf-table-display tbody tr")
    .contains("td", formName)
    .closest("tr")
    .find('a[href*="form_id="]')
    .first()
    .invoke("attr", "href")
    .then((href) => {
      const match = href.match(/form_id=(\d+)/);
      if (match) {
        const formId = match[1];
        // Store form ID as alias for later use (e.g., CSV export filename)
        cy.wrap(formId).as("formId");
        // Intercept the REST API call that loads submissions data
        cy.intercept("GET", `**/ninja-forms-submissions/submissions/get?type=data*`).as("loadSubmissionsData");
        // Navigate directly to submissions page with form ID
        cy.visitPluginPage(`nf-submissions&form_id=${formId}`);
        // Wait for the submissions data API call to complete
        cy.wait("@loadSubmissionsData", { timeout });
        // Wait for submissions table to be visible and have data
        cy.get("table.nf-submissions-table", { timeout }).should("be.visible");
        cy.get("table.nf-submissions-table tbody tr", { timeout }).should("have.length.at.least", 1);
      } else {
        throw new Error(`Could not find form ID for form: ${formName}`);
      }
    });
};

/**
 * Get the submissions table element
 * Returns chainable Cypress element for flexible assertions
 * @returns {Cypress.Chainable} - The submissions table element
 */
export const getSubmissionsTable = () => {
  return cy.get("table.nf-submissions-table");
};

/**
 * Open the first (most recent) submission in the submissions table
 * Clicks the Edit button on the first row to open the submission modal
 * Waits for the modal to appear and for submission data to render
 * @param {number} timeout - Timeout for modal to appear (default: 15000ms)
 */
export const openFirstSubmission = (timeout = 15000) => {
  cy.get("table.nf-submissions-table tbody tr").first().within(() => {
    cy.get(".row-actions .edit button").click({ force: true });
  });
  cy.get(".nf-submission-modal", { timeout }).should("be.visible");

  // Give React time to render the submission data into the modal
  cy.wait(3000);
};

/**
 * Get a field input in the submission modal by label
 *
 * Used to access submitted values when viewing a submission in the admin modal.
 * Finds the field row by label text and returns the input element.
 *
 * @param {string} labelText - The field label (e.g., "Single Line Text")
 * @returns {Cypress.Chainable} - The input element for the field
 */
export const getSubmissionValueByLabel = (labelText) => {
  return cy.get(".nf-submission-modal .nf-sub-custom-fields-table")
    .contains("label", labelText)
    .closest("tr")
    .find("input");
};

/**
 * Get a textarea field in the submission modal by label
 *
 * Used to access submitted textarea values when viewing a submission in the admin modal.
 * Finds the field row by label text and returns the textarea element.
 *
 * @param {string} labelText - The field label (e.g., "Paragraph Text")
 * @returns {Cypress.Chainable} - The textarea element for the field
 */
export const getSubmissionTextareaByLabel = (labelText) => {
  return cy.get(".nf-submission-modal .nf-sub-custom-fields-table")
    .contains("label", labelText)
    .closest("tr")
    .find("textarea");
};

/**
 * Get the submission row for a field by label
 *
 * Returns the table row containing the field for custom assertions.
 *
 * @param {string} labelText - The field label
 * @returns {Cypress.Chainable} - The table row element
 */
export const getSubmissionRowByLabel = (labelText) => {
  return cy.get(".nf-submission-modal .nf-sub-custom-fields-table")
    .contains("label", labelText)
    .closest("tr");
};

/**
 * Verify checked options in a checkbox list field in submission modal
 *
 * For listcheckbox fields, verifies that specific options are checked.
 *
 * @param {string} labelText - The field label (e.g., "Checkbox List")
 * @param {string[]} expectedLabels - Option labels that should be checked (e.g., ["One", "Three"])
 */
export const verifySubmissionCheckboxList = (labelText, expectedLabels) => {
  cy.get(".nf-submission-modal .nf-sub-custom-fields-table")
    .contains("label", labelText)
    .closest("tr")
    .within(() => {
      expectedLabels.forEach((optionLabel) => {
        cy.contains("label", optionLabel)
          .find('input[type="checkbox"]')
          .should("be.checked");
      });
    });
};

/**
 * Verify selected option in a select/radio field in submission modal
 *
 * For listselect, listradio fields, verifies the selected value.
 *
 * @param {string} labelText - The field label (e.g., "Select" or "Radio List")
 * @param {string} expectedValue - The expected selected value
 */
export const verifySubmissionSelectValue = (labelText, expectedValue) => {
  cy.get(".nf-submission-modal .nf-sub-custom-fields-table")
    .contains("label", labelText)
    .closest("tr")
    .find("select")
    .should("have.value", expectedValue);
};

/**
 * Get the submission modal element
 *
 * Returns the modal element for assertions in the test.
 * Use this to verify modal visibility state after opening/closing.
 *
 * @returns {Cypress.Chainable} - The submission modal element
 */
export const getSubmissionModal = () => {
  return cy.get(".nf-submission-modal");
};

/**
 * Close the submission modal
 *
 * Clicks the close button in the modal header.
 * Does not assert modal is closed - assertions belong in the test.
 */
export const closeSubmissionModal = () => {
  cy.get(".components-modal__header button[aria-label='Close']").click();
};

/**
 * Click the Export button on the first submission row
 *
 * Clicks the export link in the row-actions of the first submission.
 * The row-actions appear on hover, so force:true is used.
 * Does not wait for or assert on the export result - handle intercepts in the test.
 */
export const clickExportOnFirstSubmission = () => {
  cy.get("table.nf-submissions-table tbody tr").first().within(() => {
    cy.get(".row-actions .export button").click({ force: true });
  });
};

/**
 * Get the Bulk Form Exports button on the Submissions page
 * Returns chainable Cypress element for flexible assertions
 * @returns {Cypress.Chainable} - The bulk export button element
 */
export const getBulkExportButton = () => {
  return cy.get("button.nf-display-bulk-export");
};

/**
 * Get a settings metabox by its ID from the NF Settings page
 * Returns chainable Cypress element for flexible assertions
 * @param {string} metaboxId - The metabox ID (e.g., "ninja_forms_metabox_authorize_net_settings")
 * @returns {Cypress.Chainable} - The metabox element
 */
export const getSettingsMetabox = (metaboxId) => {
  return cy.get(`#${metaboxId}`);
};

/**
 * Get a settings metabox title element
 * Returns chainable Cypress element for flexible assertions
 * @param {string} metaboxId - The metabox ID
 * @returns {Cypress.Chainable} - The metabox title span element
 */
export const getMetaboxTitle = (metaboxId) => {
  return cy.get(`#${metaboxId} h3.hndle span`);
};

/*
 * FORM BUILDER COMMANDS
 **********/
/**
 * Wait for the form builder to be fully loaded
 *
 * @param {number} timeout - Timeout in milliseconds (default 30000)
 */
export const waitForBuilder = (timeout = 30000) => {
  cy.get("#nf-builder", { timeout }).should("be.visible");
};

/**
 * Force republish form to sync field IDs to database
 * Use this when you need to ensure field IDs are synced before submission testing.
 * Required for tests that verify submission data in the admin submissions modal.
 *
 * Note: Toggles a setting on Advanced tab to "dirty" the form state -
 * otherwise Publish won't trigger a save if no changes were made.
 */
export const forceRepublishForm = () => {
  // Go to Advanced tab, open Restrictions, toggle checkbox to dirty the form
  cy.get('.nf-app-menu a[title="Advanced"]').click({ force: true });
  cy.wait(500);
  cy.get('.nf-setting-wrap.restrictions').click({ force: true });
  cy.get('#nf-drawer', { timeout: 10000 }).should('be.visible');
  cy.wait(300);

  // Toggle "logged in" checkbox on then off to dirty the form
  cy.get('#logged_in').click({ force: true });
  cy.wait(200);
  cy.get('#logged_in').click({ force: true });
  cy.wait(200);

  // Close drawer
  cy.get('#nf-drawer a[title="Done"]').click({ force: true });
  cy.wait(500);

  cy.intercept("POST", "**/admin-ajax.php*").as("formSave");
  cy.get('a[title="Publish"]').click({ force: true });
  cy.wait("@formSave", { timeout: 30000 });
  cy.wait(2000);  // Allow processing time
};
