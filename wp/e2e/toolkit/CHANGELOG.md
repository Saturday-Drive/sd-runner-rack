# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2025-10-16

### Added
- **Smart Environment Detection** in `nf-e2e start` command
  - Detects if wp-env is already running for the current project (by directory hash)
  - With `--no-clean`: Automatically reuses existing environment and detected ports
  - With default cleanup: Shows warning and restarts fresh
  - Supports running multiple wp-env instances from different directories simultaneously
  - Displays detected port and container information when reusing existing environment

- **Destroy Option** in `nf-e2e cleanup` command
  - Added `--destroy` flag to completely remove WordPress environment
  - Removes Docker containers, volumes, databases, and wp-env cache
  - Uses official `@wordpress/env destroy` command
  - Added to interactive cleanup prompt as "Destroy environment" option
  - Handles permission issues with automatic sudo fallback
  - Project-specific cleanup (only destroys current project's environment)

### Changed
- `nf-e2e start` now skips the start command when environment is already running with `--no-clean`
- `nf-e2e cleanup` now has explicit options: `--artifacts`, `--results`, `--cache`
- `--all` flag in cleanup now explicitly excludes destroy (must use `--destroy` separately)
- Enhanced CLI help text for cleanup command with clear option descriptions

### Improved
- Better user feedback showing detected environment status and ports
- Clear messaging about whether environment will be reused or restarted
- Documentation updated in README.md and COMMANDS.md with new features
- Added comparison table showing differences between `--env` and `--destroy`

## [1.0.0] - 2025-10-08

### Added
- Initial release of Ninja Forms E2E Testing Toolkit
- Pre-configured Cypress setup for WordPress/Ninja Forms
- WP-env integration with default configuration
- CLI tools: `nf-e2e`, `nf-e2e-setup`, `nf-e2e-test`, `nf-e2e-cleanup`
- Test initialization command: `nf-e2e init`
- Bundled shell scripts from action-nf-central-e2e
- Custom Cypress configuration with WordPress optimizations
- Support for Failure Reproduction Plugin
- Interactive setup wizard
- Example test templates
- Comprehensive documentation

### Features
- GitHub VCS installation support
- Parallel test execution
- Browser selection (Chrome, Firefox, Electron, Edge)
- Selective addon testing (skip/add lists)
- Automatic artifact collection
- Test result reporting
- Interactive cleanup wizard
- Post-install helpful messages

### Configuration
- Default Cypress timeouts optimized for WordPress
- Retry logic (2 retries in CI mode)
- Video recording on failure
- Screenshot on failure
- Chrome security disabled for testing
- Custom task for shell command execution
- WP-CLI integration via wp-env

### Documentation
- Comprehensive README with examples
- Quick start guide
- CLI command reference
- Advanced usage patterns
- Troubleshooting guide
- GitHub Actions workflow example

[1.1.0]: https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/releases/tag/v1.1.0
[1.0.0]: https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/releases/tag/v1.0.0
