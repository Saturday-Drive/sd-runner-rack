/**
 * Debug Log Utilities for Cypress E2E Testing
 *
 * Provides functions to read and analyze WordPress debug.log
 * for PHP errors, warnings, and notices. Supports both containerized
 * (wp-env, Lando, DDEV) and direct-access (Local, MAMP, Valet) environments.
 *
 * @module util-debug-log
 * @since 1.0.0
 */

/**
 * Regex patterns for PHP log entries
 */
const PHP_ERROR_PATTERNS = {
  fatal: /PHP Fatal error:/i,
  error: /PHP Error:/i,
  warning: /PHP Warning:/i,
  notice: /PHP Notice:/i,
  deprecated: /PHP Deprecated:/i,
  strict: /PHP Strict Standards:/i,
  parse: /PHP Parse error:/i,
};

/**
 * Get the debug log file path
 * Priority:
 * 1. Cypress env debugLogPath (explicit override)
 * 2. Derived from absolutePath (for CI where plugin checkout is outside WordPress)
 * 3. Relative path ../../debug.log (fallback for when plugin is inside WordPress)
 *
 * For local environments (Local by Flywheel, MAMP, etc.):
 * - Set precli: '' (empty) in cypress config
 * - Set debugLogPath to the full path, e.g.:
 *   'C:/Users/name/Local Sites/site/app/public/wp-content/debug.log'
 */
export function getDebugLogPath() {
  const debugLogPath = Cypress.env('debugLogPath');
  const absolutePath = Cypress.env('absolutePath');

  if (debugLogPath) {
    return debugLogPath;
  }

  if (absolutePath) {
    const pluginsPath = absolutePath.replace(/\/+$/, '');
    const wpContentPath = pluginsPath.substring(0, pluginsPath.lastIndexOf('/'));
    return `${wpContentPath}/debug.log`;
  }

  return '../../debug.log';
}

/**
 * Build a command to run inside the WordPress environment.
 *
 * @param {string} command - The bash command to run (without 'wp' prefix)
 * @param {boolean} isWpCommand - If true, prepends 'wp' to the command
 * @returns {string} Full command string
 */
function buildContainerCommand(command, isWpCommand = false) {
  const precli = (Cypress.env('precli') || 'wp-env run cli ').trim();

  if (isWpCommand) {
    if (precli.endsWith(' wp') || precli === 'wp') {
      return `${precli} ${command}`;
    }
    if (!precli) {
      return `wp ${command}`;
    }
    return `${precli} wp ${command}`;
  }

  if (!precli) {
    return command;
  }
  return `${precli}bash -c "${command.replace(/"/g, '\\"')}"`;
}

/**
 * Check if we're running in a containerized environment (wp-env)
 * or have direct filesystem access (Local by Flywheel, MAMP, etc.)
 *
 * @returns {boolean} True if using container (wp-env), false for direct access
 */
function isContainerEnvironment() {
  const precli = Cypress.env('precli');

  if (!precli || precli.trim() === '') {
    return false;
  }

  return true;
}

/**
 * Read debug log using direct filesystem access
 */
function readDebugLogDirect(logPath) {
  const dirPath = logPath.substring(0, logPath.lastIndexOf('/'));

  return cy.readFile(logPath, { log: false }).then(
    (contents) => {
      return cy.wrap({
        contents: contents || '',
        exists: true,
        path: logPath,
        dirPath: dirPath,
        dirExists: true,
        dirContents: ['(file read successfully)'],
        error: null
      });
    },
    (error) => {
      return cy.wrap({
        contents: '',
        exists: false,
        path: logPath,
        dirPath: dirPath,
        dirExists: true,
        dirContents: [],
        error: error.message || 'File not found'
      });
    }
  );
}

/**
 * Read debug log using container command (wp-env, Lando, DDEV)
 */
function readDebugLogContainer(logPath) {
  const dirPath = logPath.substring(0, logPath.lastIndexOf('/'));

  const phpCode = `
    \\$path = '${logPath}';
    if (file_exists(\\$path)) {
      echo '___NF_E2E_START___';
      echo file_get_contents(\\$path);
      echo '___NF_E2E_END___';
    } else {
      echo '___NF_E2E_FILE_NOT_FOUND___';
    }
  `.replace(/\n\s*/g, ' ').trim();

  const fullCommand = buildContainerCommand(`eval "${phpCode}"`, true);

  return cy.exec(fullCommand, {
    failOnNonZeroExit: false,
    timeout: 60000,
    log: false,
  }).then((result) => {
    const rawOutput = result.stdout || '';
    const stderr = result.stderr || '';

    const startMarker = '___NF_E2E_START___';
    const endMarker = '___NF_E2E_END___';
    const notFoundMarker = '___NF_E2E_FILE_NOT_FOUND___';

    const notFound = rawOutput.includes(notFoundMarker);
    const hasMarkers = rawOutput.includes(startMarker) && rawOutput.includes(endMarker);
    const hasError = result.code !== 0 && !notFound && !hasMarkers;

    let contents = '';
    if (hasMarkers) {
      const startIdx = rawOutput.indexOf(startMarker) + startMarker.length;
      const endIdx = rawOutput.indexOf(endMarker);
      contents = rawOutput.substring(startIdx, endIdx);
    }

    if (notFound || hasError) {
      return cy.wrap({
        contents: '',
        exists: false,
        path: logPath,
        dirPath: dirPath,
        dirExists: true,
        dirContents: [],
        error: hasError ? stderr : 'File not found'
      });
    }

    return cy.wrap({
      contents: contents,
      exists: contents.length > 0,
      path: logPath,
      dirPath: dirPath,
      dirExists: true,
      dirContents: ['(file read successfully)'],
      error: null
    });
  });
}

/**
 * Read the debug log file contents.
 * Automatically detects the environment and uses the appropriate method.
 */
export function readDebugLog() {
  const logPath = getDebugLogPath();

  if (!logPath) {
    return cy.wrap({
      contents: '',
      exists: false,
      path: '',
      dirPath: '',
      dirExists: false,
      dirContents: [],
      error: 'Debug log path not configured'
    });
  }

  if (isContainerEnvironment()) {
    return readDebugLogContainer(logPath);
  } else {
    return readDebugLogDirect(logPath);
  }
}

/**
 * Normalize a log entry for deduplication
 */
function normalizeEntry(entry) {
  return entry
    .replace(/^\[\d{2}-\w{3}-\d{4}\s+\d{2}:\d{2}:\d{2}\s+\w+\]\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse debug log contents and extract PHP issues with deduplication
 * @param {string} logContents - Raw debug log contents
 * @returns {object} Categorized issues with unique entries and counts
 */
export function parseDebugLog(logContents) {
  const lines = logContents.split('\n').filter(line => line.trim());

  const issuesMaps = {
    fatal: new Map(),
    error: new Map(),
    warning: new Map(),
    notice: new Map(),
    deprecated: new Map(),
    strict: new Map(),
    parse: new Map(),
  };

  let currentEntry = '';

  lines.forEach((line) => {
    const isNewEntry = /^\[.*\]/.test(line) || /^PHP /.test(line);

    if (isNewEntry && currentEntry) {
      categorizeEntryWithDedup(currentEntry, issuesMaps);
      currentEntry = line;
    } else if (isNewEntry) {
      currentEntry = line;
    } else {
      currentEntry += '\n' + line;
    }
  });

  if (currentEntry) {
    categorizeEntryWithDedup(currentEntry, issuesMaps);
  }

  const issues = {};
  for (const [type, map] of Object.entries(issuesMaps)) {
    issues[type] = Array.from(map.entries()).map(([normalizedEntry, data]) => ({
      entry: data.firstOccurrence,
      count: data.count,
    }));
  }

  return issues;
}

function categorizeEntryWithDedup(entry, issuesMaps) {
  for (const [type, pattern] of Object.entries(PHP_ERROR_PATTERNS)) {
    if (pattern.test(entry)) {
      const trimmedEntry = entry.trim();
      const normalized = normalizeEntry(trimmedEntry);

      if (issuesMaps[type].has(normalized)) {
        const data = issuesMaps[type].get(normalized);
        data.count++;
      } else {
        issuesMaps[type].set(normalized, {
          firstOccurrence: trimmedEntry,
          count: 1,
        });
      }
      return;
    }
  }
}

function getTotalOccurrences(issueArray) {
  return issueArray.reduce((sum, item) => sum + item.count, 0);
}

/**
 * Get summary statistics from parsed issues
 */
export function getIssueSummary(issues) {
  return {
    fatal: { unique: issues.fatal.length, total: getTotalOccurrences(issues.fatal) },
    error: { unique: issues.error.length, total: getTotalOccurrences(issues.error) },
    parse: { unique: issues.parse.length, total: getTotalOccurrences(issues.parse) },
    warning: { unique: issues.warning.length, total: getTotalOccurrences(issues.warning) },
    notice: { unique: issues.notice.length, total: getTotalOccurrences(issues.notice) },
    deprecated: { unique: issues.deprecated.length, total: getTotalOccurrences(issues.deprecated) },
    strict: { unique: issues.strict.length, total: getTotalOccurrences(issues.strict) },
    totalUnique: Object.values(issues).reduce((sum, arr) => sum + arr.length, 0),
    totalOccurrences: Object.values(issues).reduce((sum, arr) => sum + getTotalOccurrences(arr), 0),
  };
}

export function hasCriticalIssues(issues) {
  return issues.fatal.length > 0 ||
         issues.error.length > 0 ||
         issues.parse.length > 0;
}

export function hasAnyIssues(issues) {
  return Object.values(issues).some(arr => arr.length > 0);
}

function entryMatchesMatcher(entry, matcher) {
  return matcher.every(str => entry.includes(str));
}

function entryMatchesAnyMatcher(entry, matchers) {
  return matchers.some(matcher => entryMatchesMatcher(entry, matcher));
}

/**
 * Filter out known issues from the parsed issues object.
 *
 * @param {object} issues - The parsed issues object from parseDebugLog()
 * @param {string[][]} matchers - Array of matchers to filter out.
 *   Each matcher is an array of strings that must ALL match for the entry to be filtered.
 * @returns {object} New issues object with matching entries removed
 */
export function filterKnownIssues(issues, matchers) {
  if (!matchers || matchers.length === 0) {
    return issues;
  }

  const filtered = {};

  for (const [type, entries] of Object.entries(issues)) {
    filtered[type] = entries.filter(item => !entryMatchesAnyMatcher(item.entry, matchers));
  }

  return filtered;
}

export function formatIssueWithCount(item, index) {
  const countSuffix = item.count > 1 ? ` (×${item.count})` : '';
  return `[${index}]${countSuffix} ${item.entry}`;
}

export function formatCountLabel(issueArray, summaryCounts) {
  const uniqueCount = issueArray.length;
  const totalOccurrences = summaryCounts.total;
  return uniqueCount === totalOccurrences
    ? `${uniqueCount}`
    : `${uniqueCount} unique (${totalOccurrences} total)`;
}

export function formatErrorDetails(issueArray) {
  return issueArray.map((item, i) => `\n${formatIssueWithCount(item, i + 1)}`).join('\n');
}

export function buildIssueTypeError(issueArray, summaryCounts, typeName) {
  const countLabel = formatCountLabel(issueArray, summaryCounts);
  const errorDetails = formatErrorDetails(issueArray);
  return `Found ${countLabel} ${typeName}(s):\n${errorDetails}`;
}

export function formatTotalLabel(summary) {
  return summary.totalUnique === summary.totalOccurrences
    ? `${summary.totalUnique}`
    : `${summary.totalUnique} unique (${summary.totalOccurrences} total)`;
}

function formatSummaryLine(label, counts) {
  const padding = ' '.repeat(14 - label.length);
  if (counts.unique === counts.total) {
    return `  ${label}:${padding}${counts.unique}\n`;
  }
  return `  ${label}:${padding}${counts.unique} unique (${counts.total} total)\n`;
}

export function formatIssuesReport(issues, summary) {
  let report = '\n========== PHP DEBUG LOG ANALYSIS ==========\n\n';

  report += `SUMMARY:\n`;
  report += formatSummaryLine('Fatal Errors', summary.fatal);
  report += formatSummaryLine('Errors', summary.error);
  report += formatSummaryLine('Parse Errors', summary.parse);
  report += formatSummaryLine('Warnings', summary.warning);
  report += formatSummaryLine('Notices', summary.notice);
  report += formatSummaryLine('Deprecated', summary.deprecated);
  report += formatSummaryLine('Strict', summary.strict);
  report += `  ─────────────────────────────────────\n`;
  if (summary.totalUnique === summary.totalOccurrences) {
    report += `  TOTAL:        ${summary.totalUnique}\n\n`;
  } else {
    report += `  TOTAL:        ${summary.totalUnique} unique (${summary.totalOccurrences} total)\n\n`;
  }

  const sections = [
    { name: 'FATAL ERRORS', items: issues.fatal, counts: summary.fatal },
    { name: 'ERRORS', items: issues.error, counts: summary.error },
    { name: 'PARSE ERRORS', items: issues.parse, counts: summary.parse },
    { name: 'WARNINGS', items: issues.warning, counts: summary.warning },
    { name: 'NOTICES', items: issues.notice, counts: summary.notice },
    { name: 'DEPRECATED', items: issues.deprecated, counts: summary.deprecated },
    { name: 'STRICT STANDARDS', items: issues.strict, counts: summary.strict },
  ];

  sections.forEach(({ name, items, counts }) => {
    if (items.length > 0) {
      const header = counts.unique === counts.total
        ? `${name} (${counts.unique})`
        : `${name} (${counts.unique} unique, ${counts.total} total)`;
      report += `\n─── ${header} ───\n\n`;
      items.forEach((item, index) => {
        const countSuffix = item.count > 1 ? ` (×${item.count})` : '';
        report += `[${index + 1}]${countSuffix} ${item.entry}\n\n`;
      });
    }
  });

  report += '=============================================\n';

  return report;
}

function clearDebugLogDirect(logPath) {
  return cy.writeFile(logPath, '', { log: false });
}

function clearDebugLogContainer(logPath) {
  const clearCmd = `echo '' > '${logPath}'`;
  return cy.exec(buildContainerCommand(clearCmd), { failOnNonZeroExit: false });
}

/**
 * Clear the debug log file.
 * Automatically detects the environment and uses the appropriate method.
 */
export function clearDebugLog() {
  const logPath = getDebugLogPath();

  if (isContainerEnvironment()) {
    return clearDebugLogContainer(logPath);
  } else {
    return clearDebugLogDirect(logPath);
  }
}

export function escapeHtml(text) {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function renderReportHtml(report) {
  return `
    <pre style="
      font-family: monospace;
      font-size: 12px;
      padding: 20px;
      background: #1e1e1e;
      color: #d4d4d4;
      white-space: pre-wrap;
      margin: 0;
    ">${escapeHtml(report)}</pre>
  `;
}

export function displayDebugLogSummary(issues, summary, screenshotName = 'debug-log-summary') {
  cy.log(`Total issues found: ${formatTotalLabel(summary)}`);

  if (hasAnyIssues(issues)) {
    const report = formatIssuesReport(issues, summary);

    console.log(report);

    cy.document().then((doc) => {
      doc.body.innerHTML = renderReportHtml(report);
    });
    cy.screenshot(screenshotName);
  } else {
    cy.log('Debug log is clean - no PHP issues detected');
  }
}

/**
 * Create a describe block for PHP Debug Log Analysis.
 * Call this at the end of your test file to add debug log checks.
 *
 * @param {string[][]} [matchers=[]] - Matchers to filter out known issues.
 *   Each matcher is an array of strings that must ALL match for the entry to be filtered.
 *   Import your repository's NON_BLOCKING_ISSUES from a config file in cypress/support/.
 *
 * @example
 * import { describeDebugLogAnalysis } from "../support/util-debug-log";
 * import { NON_BLOCKING_ISSUES } from "../support/debug-log-config";
 * describeDebugLogAnalysis(NON_BLOCKING_ISSUES);
 */
export function describeDebugLogAnalysis(matchers = []) {

  describe("PHP Debug Log Analysis", () => {
    let issues;
    let summary;

    before(() => {
      readDebugLog().then((result) => {
        const allIssues = parseDebugLog(result.contents);
        issues = filterKnownIssues(allIssues, matchers);
        summary = getIssueSummary(issues);
      });
    });

    it("has no PHP fatal errors", () => {
      if (issues.fatal.length > 0) {
        throw new Error(buildIssueTypeError(issues.fatal, summary.fatal, "PHP Fatal Error"));
      }
      cy.log("No PHP fatal errors found");
    });

    it("has no PHP errors", () => {
      if (issues.error.length > 0) {
        throw new Error(buildIssueTypeError(issues.error, summary.error, "PHP Error"));
      }
      cy.log("No PHP errors found");
    });

    it("has no PHP parse errors", () => {
      if (issues.parse.length > 0) {
        throw new Error(buildIssueTypeError(issues.parse, summary.parse, "PHP Parse Error"));
      }
      cy.log("No PHP parse errors found");
    });

    it("has no PHP warnings", () => {
      if (issues.warning.length > 0) {
        throw new Error(buildIssueTypeError(issues.warning, summary.warning, "PHP Warning"));
      }
      cy.log("No PHP warnings found");
    });

    it("has no PHP notices", () => {
      if (issues.notice.length > 0) {
        throw new Error(buildIssueTypeError(issues.notice, summary.notice, "PHP Notice"));
      }
      cy.log("No PHP notices found");
    });

    it("has no PHP deprecated warnings", () => {
      if (issues.deprecated.length > 0) {
        throw new Error(buildIssueTypeError(issues.deprecated, summary.deprecated, "PHP Deprecated Warning"));
      }
      cy.log("No PHP deprecated warnings found");
    });

    it("has no PHP strict standards violations", () => {
      if (issues.strict.length > 0) {
        throw new Error(buildIssueTypeError(issues.strict, summary.strict, "PHP Strict Standards Violation"));
      }
      cy.log("No PHP strict standards violations found");
    });

    it("displays full debug log summary", () => {
      displayDebugLogSummary(issues, summary);
    });
  });
}
