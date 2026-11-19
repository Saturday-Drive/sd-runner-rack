describe('WordPress Admin - Basic Tests', () => {
  const wpAdmin = {
    username: 'admin',
    password: 'password',
  };

  beforeEach(() => {
    // Visit WordPress login page
    cy.visit('/wp-admin');
  });

  it('should display the login page', () => {
    cy.get('#user_login').should('exist');
    cy.get('#user_pass').should('exist');
    cy.get('#wp-submit').should('exist');
  });

  it('should login successfully', () => {
    cy.get('#user_login').type(wpAdmin.username);
    cy.get('#user_pass').type(wpAdmin.password);
    cy.get('#wp-submit').click();

    // Should be redirected to admin dashboard
    cy.url().should('include', '/wp-admin');
    cy.get('body.wp-admin').should('exist');
  });

  it('should have Ninja Forms installed', () => {
    cy.exec('npx wp-env run cli wp plugin is-installed ninja-forms', {
      env: process.env,
    }).then((result) => {
      expect(result.code).to.equal(0);
    });
  });

  it('should access Ninja Forms dashboard', () => {
    // Login first
    cy.get('#user_login').type(wpAdmin.username);
    cy.get('#user_pass').type(wpAdmin.password);
    cy.get('#wp-submit').click();

    // Visit Ninja Forms
    cy.visit('/wp-admin/admin.php?page=ninja-forms');
    cy.get('.nf-admin').should('exist');
  });
});
