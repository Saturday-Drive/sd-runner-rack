/**
 * Label-Based Field Utilities for Cypress E2E Testing
 *
 * Provides robust, label-based field selection and interaction helpers
 * for Ninja Forms front-end tests. Using labels (rather than CSS classes
 * or field IDs) makes tests resilient to markup changes.
 *
 * @module util-fields
 * @since 1.0.0
 */

/**
 * Get a field container by its label text
 *
 * @param {string} labelText - The field label (e.g., "Appointment Time")
 * @returns {Cypress.Chainable} The field container element
 */
export const getFieldByLabel = (labelText) => {
  return cy.contains('.nf-label-span', labelText).closest('.nf-field-container');
};

/**
 * Set time value on a Time Only date field by label
 *
 * Time Only fields render as two select dropdowns (hour and minute),
 * NOT a text input. This helper properly interacts with those selects.
 *
 * @param {string} labelText - The field label
 * @param {string} hour - Hour value (00-23 for 24h, 01-12 for 12h)
 * @param {string} minute - Minute value (00, 05, 10, etc. based on increment)
 */
export const setTimeFieldByLabel = (labelText, hour, minute) => {
  getFieldByLabel(labelText).within(() => {
    cy.get('select.hour').select(hour);
    cy.get('select.minute').select(minute);
  });
};

/**
 * Assert time value on a Time Only date field by label
 *
 * @param {string} labelText - The field label
 * @param {string} hour - Expected hour value
 * @param {string} minute - Expected minute value
 */
export const assertTimeFieldByLabel = (labelText, hour, minute) => {
  getFieldByLabel(labelText).within(() => {
    cy.get('select.hour').should('have.value', hour);
    cy.get('select.minute').should('have.value', minute);
  });
};

/**
 * Set text field value by label
 *
 * @deprecated Use setTextByLabel instead - it handles both DOM structures
 * @param {string} labelText - The field label
 * @param {string} value - The text value to enter
 */
export const setTextFieldByLabel = (labelText, value) => {
  getFieldByLabel(labelText).find('input').clear().type(value);
};

/**
 * Set text field value by label (preferred)
 *
 * This is the preferred method over setTextFieldByLabel because it uses
 * .nf-field-label selector which works for both DOM structures:
 * - Fields with <span class="nf-label-span"> (date fields)
 * - Fields with <label> elements (textbox fields)
 *
 * @param {string} labelText - The field label
 * @param {string} value - The text value to enter
 */
export const setTextByLabel = (labelText, value) => {
  cy.contains(".nf-field-label", labelText)
    .closest(".nf-field-container")
    .find("input[type='text']")
    .clear()
    .type(value);
};

/**
 * Set email field value by label
 *
 * @param {string} labelText - The field label
 * @param {string} value - The email value to enter
 */
export const setEmailByLabel = (labelText, value) => {
  cy.contains(".nf-field-label", labelText)
    .closest(".nf-field-container")
    .find("input[type='email']")
    .clear()
    .type(value);
};

/**
 * Set phone field value by label
 *
 * @param {string} labelText - The field label
 * @param {string} value - The phone value to enter
 */
export const setPhoneByLabel = (labelText, value) => {
  cy.contains(".nf-field-label", labelText)
    .closest(".nf-field-container")
    .find("input[type='tel']")
    .clear()
    .type(value);
};

/**
 * Assert text field value by label
 *
 * @param {string} labelText - The field label
 * @param {string} value - Expected value
 */
export const assertTextFieldByLabel = (labelText, value) => {
  getFieldByLabel(labelText).find('input').should('have.value', value);
};

/**
 * Set textarea field value by label
 *
 * Uses .nf-field-label selector which works for both DOM structures:
 * - Fields with <span class="nf-label-span">
 * - Fields with <label> elements
 *
 * @param {string} labelText - The field label
 * @param {string} value - The text value to enter
 */
export const setTextareaByLabel = (labelText, value) => {
  cy.contains(".nf-field-label", labelText)
    .closest(".nf-field-container")
    .find("textarea")
    .clear()
    .type(value);
};

/**
 * Assert textarea field value by label
 *
 * @param {string} labelText - The field label
 * @param {string} value - Expected value
 */
export const assertTextareaByLabel = (labelText, value) => {
  getFieldByLabel(labelText).find('textarea').should('have.value', value);
};

/**
 * Set select field value by label
 *
 * @param {string} labelText - The field label
 * @param {string} value - The option value to select
 */
export const setSelectFieldByLabel = (labelText, value) => {
  getFieldByLabel(labelText).find('select').select(value);
};

/**
 * Assert select field value by label
 *
 * @param {string} labelText - The field label
 * @param {string} value - Expected selected value
 */
export const assertSelectFieldByLabel = (labelText, value) => {
  getFieldByLabel(labelText).find('select').should('have.value', value);
};

/**
 * Set checkbox field by label
 *
 * Uses .nf-field-label selector which works for both DOM structures:
 * - Fields with <span class="nf-label-span">
 * - Fields with <label> elements (single checkbox)
 *
 * @param {string} labelText - The field label
 */
export const checkFieldByLabel = (labelText) => {
  cy.contains(".nf-field-label", labelText)
    .closest(".nf-field-container")
    .find('input[type="checkbox"]')
    .check();
};

/**
 * Uncheck checkbox field by label
 *
 * @param {string} labelText - The field label
 */
export const uncheckFieldByLabel = (labelText) => {
  cy.contains(".nf-field-label", labelText)
    .closest(".nf-field-container")
    .find('input[type="checkbox"]')
    .uncheck();
};

/**
 * Assert checkbox state by label
 *
 * @param {string} labelText - The field label
 * @param {boolean} checked - Expected checked state
 */
export const assertCheckboxByLabel = (labelText, checked) => {
  cy.contains(".nf-field-label", labelText)
    .closest(".nf-field-container")
    .find('input[type="checkbox"]')
    .should(checked ? 'be.checked' : 'not.be.checked');
};

/**
 * Check specific options in a checkbox list by field label and option labels
 *
 * For listcheckbox fields that contain multiple checkbox options.
 * Finds the field by its main label, then checks options by their individual labels.
 *
 * @param {string} fieldLabel - The field label (e.g., "Checkbox List")
 * @param {string|string[]} optionLabels - Option label(s) to check (e.g., "One" or ["One", "Two"])
 */
export const checkListOptionsByLabel = (fieldLabel, optionLabels) => {
  const labels = Array.isArray(optionLabels) ? optionLabels : [optionLabels];
  cy.contains(".nf-field-label", fieldLabel)
    .closest(".nf-field-container")
    .within(() => {
      labels.forEach((optionLabel) => {
        cy.contains("label", optionLabel)
          .prev('input[type="checkbox"]')
          .check();
      });
    });
};

/**
 * Select a radio option by field label and option label
 *
 * For listradio fields. Finds the field by its main label,
 * then selects the radio option by its individual label.
 *
 * @param {string} fieldLabel - The field label (e.g., "Radio List")
 * @param {string} optionLabel - The option label to select (e.g., "Two")
 */
export const selectRadioByLabel = (fieldLabel, optionLabel) => {
  cy.contains(".nf-field-label", fieldLabel)
    .closest(".nf-field-container")
    .within(() => {
      cy.contains("label", optionLabel)
        .prev('input[type="radio"]')
        .check();
    });
};

/**
 * Select an option in a dropdown by field label and option text
 *
 * For listselect, listcountry, liststate fields.
 * Uses exact text matching to avoid false matches (e.g., "Select" vs "Multi-Select").
 *
 * @param {string} fieldLabel - The field label (e.g., "Select" or "Country")
 * @param {string} optionText - The option text to select (e.g., "Two" or "Canada")
 */
export const selectByLabel = (fieldLabel, optionText) => {
  cy.get(".nf-field-container:has(select)")
    .filter((index, el) => {
      const labelEl = Cypress.$(el).find(".nf-field-label");
      return labelEl.text().trim() === fieldLabel;
    })
    .find("select")
    .select(optionText);
};

/**
 * Select multiple options in a multi-select by field label
 *
 * For listmultiselect fields.
 *
 * @param {string} fieldLabel - The field label (e.g., "Multi-Select")
 * @param {string[]} optionTexts - Array of option texts to select (e.g., ["One", "Three"])
 */
export const selectMultipleByLabel = (fieldLabel, optionTexts) => {
  cy.contains(".nf-field-label", fieldLabel)
    .closest(".nf-field-container")
    .find("select")
    .select(optionTexts);
};

/**
 * Select an image option by field label and index (0-based)
 *
 * For listimage fields. These use radio buttons but with sr-only (screen reader only) inputs.
 *
 * @param {string} fieldLabel - The field label (e.g., "Select Image")
 * @param {number} index - The 0-based index of the image to select
 */
export const selectImageByIndex = (fieldLabel, index) => {
  cy.contains(".nf-field-label", fieldLabel)
    .closest(".nf-field-container")
    .find(`input[type="radio"]`)
    .eq(index)
    .check({ force: true }); // force needed because inputs are sr-only
};

/**
 * Click Save Progress button and wait for save to complete
 */
export const clickSaveProgress = () => {
  cy.intercept("POST", "**/admin-ajax.php").as("saveProgress");
  cy.get('.nf-form-content input[type="button"][value="Save Progress"]').click();
  cy.wait("@saveProgress", { timeout: 15000 }).then((interception) => {
    expect(interception.response.statusCode).to.be.oneOf([200, 302]);
  });
};

/**
 * Visit a test page and wait for saved progress to load via REST API
 *
 * @param {string} pageName - The test page name (e.g., "204-time-field-progress")
 */
export const visitPageAndWaitForSavedProgress = (pageName) => {
  cy.intercept("GET", "**/ninja-forms-save-progress/v1/saves/**").as("getSaves");
  cy.visitTestPage(pageName);
  cy.wait("@getSaves", { timeout: 15000 }).then((interception) => {
    expect(interception.response.statusCode).to.eq(200);
  });
};
