/*
 * INTERACT WITH INPUTS
 * includes textboxes and buttons
 **********/
/**
 * Type new textbox value into input of given Id
 *
 * @param {string} elementId
 * @param {string} newTextboxValue
 */
export const textboxValueById = (elementId, newTextboxValue) => {
  cy.get("input#" + elementId)
    .clear()
    .type(newTextboxValue);
};
/**
 * Type new textbox value into input of given name
 *
 * @param {string} elementName
 * @param {string} newTextboxValue
 */
export const textboxValueByName = (elementName, newTextboxValue) => {
  cy.get("input[name='" + elementName + "']")
    .clear()
    .type(newTextboxValue);
};

/**
 * Type new textbox value into input of given value attribute
 *
 * This function finds an input element by its current value attribute
 * and types a new value into it. Useful when you need to locate and
 * update an input field based on its existing value.
 *
 * @param {string} currentValue - The current value attribute of the input element
 * @param {string} newTextboxValue - The new value to type into the input
 */
export const textboxValueByValue = (currentValue, newTextboxValue) => {
  cy.get("input[value='" + currentValue + "']")
    .clear()
    .type(newTextboxValue);
};

/**
 * Click a button with a given title
 *
 * @param {string} buttonTitle
 */
export const buttonClickByTitle = (buttonTitle, isForce = false) => {
  cy.get('a[title="' + buttonTitle + '"]').eq(0).click({force: isForce});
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
 * Click a button with a given name
 * 
 * @param {string} buttonName
 */
export const clickInputByName = (buttonName) => {
  cy.get('input[name="' + buttonName + '"]').click();
};

/**
 * Click any element with the given text
 * 
 * @param {string} buttonText 
 */
export const clickByButtonText = (buttonText, force = false)=>{
  cy.contains(buttonText).click({force: force});
};

/**
 * Click an input with a given title
 * 
 * @param {string} inputTitle
 */
 export const clickInputByTitle = (inputTitle, force = false) => {
  cy.get('input[title="' + inputTitle + '"]').click({force: force});
};

/**
 * Click input element with the given value
 * 
 * @param {string} value
 */
export const clickInputByValue = (value, force = false)=>{
  cy.get('input[value="' + value + '"]').click({force: force});
};

/**
 * Type new value into input based on the position and the input type of the field on the form
 *
 * @param {int} elementPosition
 * @param {string} inputType
 * @param {string} newTextboxValue
 */
 export const valueByPosition = (elementPosition, inputType, newTextboxValue) => {
  cy.get('.nf-form-content '+inputType+'.ninja-forms-field').eq(elementPosition)
    .clear()
    .type(newTextboxValue);
};

/**
 * Check a checkbox field based on its position in a form ( considering all types of input fields for the position )
 *
 * @param {int} elementPosition
 * @param {bool} force check event
 */
 export const checkByPosition = (elementPosition, force = false) => {
  cy.get('.nf-form-content input.ninja-forms-field').eq(elementPosition).check({force: force});
};

/**
 * Uncheck a column visibility checkbox by its label text
 * Used on the Submissions page column controls to hide a column
 *
 * @param {string} labelText - The column label (e.g., "Email", "Message", "#", "Name", "Date")
 * @param {boolean} force - Force the action (default: true)
 */
export const uncheckColumnVisibilityByLabel = (labelText, force = true) => {
  cy.get('.nf-table-controls .nf-hide-columns div')
    .contains('label', labelText)
    .find('input[type="checkbox"]')
    .uncheck({force});
  // Verify the column header is actually removed from the table
  cy.get('.nf-submissions-table thead tr').last()
    .should('not.contain', labelText);
};

/**
 * Check a column visibility checkbox by its label text
 * Used on the Submissions page column controls to show a column
 *
 * @param {string} labelText - The column label (e.g., "Email", "Message", "#", "Name", "Date")
 * @param {boolean} force - Force the action (default: true)
 */
export const checkColumnVisibilityByLabel = (labelText, force = true) => {
  cy.get('.nf-table-controls .nf-hide-columns div')
    .contains('label', labelText)
    .find('input[type="checkbox"]')
    .check({force});
  // Verify the column header is actually added to the table
  cy.get('.nf-submissions-table thead tr').last()
    .should('contain', labelText);
};