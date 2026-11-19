/**
 * Example E2E Test using NF E2E Data Generator
 *
 * This demonstrates how to use test data commands to create forms
 * and submissions for testing Ninja Forms functionality.
 * Test data is fetched from: https://github.com/Saturday-Drive/nf-e2e-test-data
 */

describe('E2E Data Generator Example', () => {

  /**
   * Example 1: Generate entire collection before all tests
   * Useful for testing multiple forms in one suite
   */
  describe('Collection-based Testing', () => {
    before(() => {
      // Generate all test data for post-creation collection
      cy.generateTestData('post-creation');
    });

    after(() => {
      // Clean up after all tests
      cy.cleanupForms();
    });

    it('should display form from E2E Data Generator collection', () => {
      // Visit the auto-generated page (E2E Data Generator creates pages with test names)
      cy.visitTestPage('97-post-creation');

      // Form should be visible
      cy.get('.nf-form-cont').should('be.visible');
      cy.get('.nf-field-container').should('have.length.greaterThan', 0);
    });

    it('should get form ID from test name', () => {
      cy.getFormIdByTestName('97-post-creation').then((formId) => {
        expect(formId).to.be.a('number');
        expect(formId).to.be.greaterThan(0);
        cy.log(`Form ID: ${formId}`);
      });
    });
  });

  /**
   * Example 2: Generate single test for each test case
   * Useful for isolated tests with specific fixtures
   */
  describe('Single Test Generation', () => {
    beforeEach(() => {
      // Clean slate for each test
      cy.cleanupForms();
    });

    it('should create form from single fixture', () => {
      // Generate just one test case
      cy.generateSingleTest('post-creation', '97-post-creation');

      // Visit the generated page
      cy.visitTestPage('97-post-creation');

      // Interact with the form
      cy.get('input[name="your_title"]').should('exist').type('Test Post Title');
      cy.get('textarea[name="your_content"]').should('exist').type('Test post content');

      // Submit form
      cy.get('.nf-form-content button[type="submit"]').click();

      // Verify submission success
      cy.contains('Form submitted successfully', { timeout: 10000 }).should('be.visible');
    });
  });

  /**
   * Example 3: Using HTTP method to create forms
   * Alternative to WP-CLI approach
   */
  describe('HTTP-based Form Creation', () => {
    beforeEach(() => {
      cy.cleanupForms();
    });

    it('should create form via HTTP request', () => {
      // Create form using URL parameters (E2E Data Generator feature)
      cy.createFormFromFixture('post-creation', 'multiple-csv-headers');

      // Visit the generated page
      cy.visit('/multiple-csv-headers');

      // Form should be created and visible
      cy.get('.nf-form-cont').should('exist');
    });
  });

  /**
   * Example 4: Testing with pre-existing submissions
   * Use when you need submission data
   */
  describe('Testing with Submissions', () => {
    before(() => {
      // Generate test with both form and submissions
      cy.generateSingleTest('pdf-submissions', 'populate-merge-tags');
    });

    after(() => {
      cy.cleanupForms();
    });

    it('should have pre-populated submissions', () => {
      // Get the form ID
      cy.getFormIdByTestName('populate-merge-tags').then((formId) => {
        // Visit submissions page for this form
        cy.login('admin', 'password');
        cy.visitSubmissionsPage(formId.toString());

        // Verify submissions exist
        cy.get('.submissions-table tbody tr').should('have.length.greaterThan', 0);
      });
    });
  });

  /**
   * Example 5: Cleanup strategies
   */
  describe('Cleanup Examples', () => {
    it('should cleanup only submissions', () => {
      // Generate test data
      cy.generateSingleTest('ninja-forms', '6201-recaptcha-invisible');

      // Get form ID before cleanup
      let formId;
      cy.getFormIdByTestName('6201-recaptcha-invisible').then((id) => {
        formId = id;
      });

      // Clean only submissions (forms remain)
      cy.cleanupSubmissions();

      // Form should still exist
      cy.visitTestPage('6201-recaptcha-invisible');
      cy.get('.nf-form-cont').should('exist');
    });

    it('should cleanup everything', () => {
      // Generate test data
      cy.generateSingleTest('ninja-forms', '6201-recaptcha-invisible');

      // Verify form exists
      cy.visitTestPage('6201-recaptcha-invisible');

      // Clean everything
      cy.cleanupForms();

      // Form page should not exist
      cy.visit('/6201-recaptcha-invisible', { failOnStatusCode: false });
      cy.get('.nf-form-cont').should('not.exist');
    });
  });

  /**
   * Example 6: Multi-addon testing
   */
  describe('Multi-Addon Testing', () => {
    before(() => {
      // Generate data for multiple collections
      cy.generateTestData('stripe');
      cy.generateTestData('pdf-submissions');
    });

    after(() => {
      cy.cleanupForms();
    });

    it('should test Stripe integration', () => {
      cy.visitTestPage('metabox-display');
      cy.get('.nf-form-cont').should('exist');
      // Add Stripe-specific assertions here
    });

    it('should test PDF Submissions', () => {
      cy.visitTestPage('date-in-header');
      cy.get('.nf-form-cont').should('exist');
      // Add PDF-specific assertions here
    });
  });

  /**
   * Example 7: Real-world test scenario
   */
  describe('Complete User Journey', () => {
    beforeEach(() => {
      cy.cleanupForms();
      cy.generateSingleTest('post-creation', '97-post-creation');
    });

    it('should create a post via form submission', () => {
      // Visit the form page
      cy.visitTestPage('97-post-creation');

      // Fill out the form
      cy.get('input[name="your_title"]').type('My Test Post');
      cy.get('textarea[name="your_content"]').type('This is the post content created via Ninja Forms.');
      cy.get('select[name="terms"]').select('Thing1, Thing2, Thing3');

      // Submit the form
      cy.get('.nf-form-content button[type="submit"]').click();

      // Wait for success message
      cy.contains('Thank you', { timeout: 10000 }).should('be.visible');

      // Verify post was created in WordPress
      cy.login('admin', 'password');
      cy.visit('/wp-admin/edit.php');

      // Should see the created post
      cy.contains('My Test Post').should('exist');
    });
  });
});
