/**
 * Debug Log Configuration — Common Known Issues
 *
 * Known issues in Ninja Forms core, the E2E toolkit, or PHP/WP-CLI
 * that are filtered out so they don't fail add-on tests.
 *
 * Each matcher is an array of strings that must ALL match the log entry.
 * Repos can extend this list with repo-specific matchers:
 *
 * @example
 * import { NON_BLOCKING_ISSUES as BASE_ISSUES } from '../support/debug-log-config';
 * const REPO_ISSUES = [
 *   ...BASE_ISSUES,
 *   ['repo-specific pattern', 'file.php on line 42'],
 * ];
 * describeDebugLogAnalysis(REPO_ISSUES);
 *
 * @module debug-log-config
 * @since 1.0.0
 */
export const NON_BLOCKING_ISSUES = [
  // https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/issues/2
  // PHP 8.4/8.5: Implicit nullable parameter deprecation in data generator
  ['NF_E2E_FileLoader::getContents(): Implicitly marking parameter', 'as nullable is deprecated', 'nf-e2e-data-generator.php on line 362'],

  // https://github.com/Saturday-Drive/nf-e2e-testing-toolkit/issues/4
  // PHP 8.5: WP-CLI Colors.php null array offset deprecation
  ['Using null as an array offset is deprecated', 'Colors.php on line 95'],

  // https://github.com/saturday-drive/ninja-forms/issues/7627
  // Date.php array key warnings when time value format doesn't match expected comma-separated format
  ['Undefined array key 1', 'Date.php on line 274'],
  ['Undefined array key 2', 'Date.php on line 275'],
];
