const { defineConfig } = require('cypress')

module.exports = defineConfig({
  video: false,
  videoOnFailOnly: true,
  videoCompression: 32,
  viewportWidth: 1920,
  defaultCommandTimeout: 12000,
  pageLoadTimeout: 60000,
  responseTimeout: 30000,
  requestTimeout: 10000,
  chromeWebSecurity: false,
  env: {
    wp_site: {
      url: 'http://localhost:8888',
      user: 'admin',
      pass: 'password',
    },
    /**
     * WP-CLI command prefix - the prefix before 'wp' commands
     *
     * Examples:
     * - wp-env:           'wp-env run cli '  (default)
     * - Lando:            'lando '
     * - DDEV:             'ddev '
     * - Valet/Local/MAMP: ''  (empty - wp-cli runs directly)
     *
     * The toolkit will automatically add 'wp' after this prefix.
     * So 'lando ' becomes 'lando wp <command>'
     */
    precli: 'wp-env run cli ',
    githubApiUrl: 'https://api.github.com/repos/Saturday-Drive/',
    absolutePath: '/var/www/html/wp-content/plugins/',
    pluginSlug: '',
    currentRepo: '',
    GITHUB_TOKEN: '',
  },
  retries: {
    runMode: 2,
    openMode: 0
  },
  projectId: 'sd_nf_core',
  e2e: {
    setupNodeEvents(on, config) {
      // Add task to run commands with better error handling
      on('task', {
        runCommand(command) {
          console.log('Running command:', command);
          try {
            return require('child_process').execSync(command, {
              encoding: 'utf8',
              stdio: 'pipe',
              timeout: 60000
            });
          } catch (error) {
            console.error('Command failed:', error.message);
            return error.message;
          }
        }
      });
      return require('./cypress/plugins/index.js')(on, config)
    },
    baseUrl: 'http://localhost:8888',
    specPattern: [
      'cypress/**/*.test.js',
      'cypress/**/*.spec.js',
      'cypress/e2e/**/*.js',
      'cypress/integration/**/*.js'
    ],
    excludeSpecPattern: [
      'cypress/**/util-*.js',
      'cypress/**/*-config.js',
      'cypress/support/**'
    ]
  },
})
