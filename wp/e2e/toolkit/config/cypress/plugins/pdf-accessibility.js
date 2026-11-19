/**
 * PDF Accessibility Tasks for Cypress
 *
 * Provides PDF accessibility checking capabilities using pdfjs-dist
 * for verifying basic accessibility requirements in exported PDFs.
 *
 * Tasks:
 * - checkPdfHasText: Verify PDF contains extractable text (not just images)
 * - checkPdfMetadata: Get document metadata (title, language, author)
 * - checkPdfTagged: Check if PDF is tagged for accessibility
 * - extractPdfTextContent: Extract all text with positions for reading order analysis
 * - checkPdfTextContent: Verify specific text exists in the PDF
 *
 * @module pdf-accessibility
 */
const fs = require("fs");
const path = require("path");

// Lazy-load pdfjs to avoid startup overhead
let pdfjs = null;

/**
 * Initialize pdfjs-dist for Node.js
 */
function initPdfJs() {
  if (!pdfjs) {
    pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
    // Disable worker for Node.js environment
    pdfjs.GlobalWorkerOptions.workerSrc = "";
  }
}

/**
 * Load a PDF document
 *
 * @param {string} pdfPath - Path to the PDF file
 * @returns {Promise<object>} PDF document object
 */
async function loadPdf(pdfPath) {
  initPdfJs();
  const absolutePath = path.resolve(pdfPath);

  if (!fs.existsSync(absolutePath)) {
    throw new Error(`PDF file not found: ${absolutePath}`);
  }

  const data = new Uint8Array(fs.readFileSync(absolutePath));
  return pdfjs.getDocument({ data, verbosity: 0 }).promise;
}

// =============================================================================
// Text Extraction and Verification
// =============================================================================

/**
 * Check if PDF contains extractable text (not just images of text)
 *
 * @param {object} options - Check options
 * @param {string} options.pdfPath - Path to the PDF file
 * @param {number} [options.minTextLength=10] - Minimum text length to consider valid
 * @returns {Promise<object>} Result with text stats and pass/fail
 */
async function checkPdfHasText({ pdfPath, minTextLength = 10 }) {
  const doc = await loadPdf(pdfPath);
  const results = {
    pdfPath: path.resolve(pdfPath),
    pageCount: doc.numPages,
    pages: [],
    totalCharacters: 0,
    totalWords: 0,
    hasText: false,
    message: "",
  };

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum);
    const textContent = await page.getTextContent();

    const pageText = textContent.items
      .map((item) => item.str)
      .join(" ")
      .trim();

    const wordCount = pageText.split(/\s+/).filter((w) => w.length > 0).length;

    results.pages.push({
      page: pageNum,
      characterCount: pageText.length,
      wordCount,
      hasText: pageText.length >= minTextLength,
      sample: pageText.substring(0, 100) + (pageText.length > 100 ? "..." : ""),
    });

    results.totalCharacters += pageText.length;
    results.totalWords += wordCount;
  }

  results.hasText = results.totalCharacters >= minTextLength;
  results.message = results.hasText
    ? `PDF contains ${results.totalWords} words across ${doc.numPages} page(s)`
    : `PDF has insufficient text (${results.totalCharacters} chars, minimum: ${minTextLength})`;

  return results;
}

/**
 * Extract all text content with positions for reading order analysis
 *
 * @param {object} options - Extraction options
 * @param {string} options.pdfPath - Path to the PDF file
 * @param {number} [options.page] - Specific page to extract (1-indexed), or all if omitted
 * @returns {Promise<object>} Text content with positions
 */
async function extractPdfTextContent({ pdfPath, page = null }) {
  const doc = await loadPdf(pdfPath);
  const results = {
    pdfPath: path.resolve(pdfPath),
    pageCount: doc.numPages,
    pages: [],
  };

  const pagesToProcess = page
    ? [page]
    : Array.from({ length: doc.numPages }, (_, i) => i + 1);

  for (const pageNum of pagesToProcess) {
    if (pageNum < 1 || pageNum > doc.numPages) {
      throw new Error(
        `Invalid page number: ${pageNum}. PDF has ${doc.numPages} pages.`
      );
    }

    const pdfPage = await doc.getPage(pageNum);
    const textContent = await pdfPage.getTextContent();
    const viewport = pdfPage.getViewport({ scale: 1.0 });

    const items = textContent.items.map((item) => {
      // Transform contains: [scaleX, skewX, skewY, scaleY, translateX, translateY]
      const [, , , , x, y] = item.transform;
      return {
        text: item.str,
        x: Math.round(x),
        y: Math.round(viewport.height - y), // Convert to top-down coordinates
        width: Math.round(item.width),
        height: Math.round(item.height),
        fontName: item.fontName,
      };
    });

    // Sort by reading order (top-to-bottom, left-to-right)
    const sortedItems = [...items].sort((a, b) => {
      const yDiff = a.y - b.y;
      // If on roughly the same line (within 5px), sort by x
      if (Math.abs(yDiff) < 5) {
        return a.x - b.x;
      }
      return yDiff;
    });

    results.pages.push({
      page: pageNum,
      width: Math.round(viewport.width),
      height: Math.round(viewport.height),
      itemCount: items.length,
      items: sortedItems,
      fullText: sortedItems.map((item) => item.text).join(" "),
    });
  }

  return results;
}

/**
 * Check if specific text exists in the PDF
 *
 * @param {object} options - Check options
 * @param {string} options.pdfPath - Path to the PDF file
 * @param {string|string[]} options.expectedText - Text or array of texts to find
 * @param {boolean} [options.caseSensitive=false] - Case-sensitive matching
 * @returns {Promise<object>} Result with found/missing texts
 */
async function checkPdfTextContent({
  pdfPath,
  expectedText,
  caseSensitive = false,
}) {
  const doc = await loadPdf(pdfPath);
  const textsToFind = Array.isArray(expectedText) ? expectedText : [expectedText];

  // Extract all text from the PDF
  let fullText = "";
  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum);
    const textContent = await page.getTextContent();
    fullText += textContent.items.map((item) => item.str).join(" ") + " ";
  }

  const searchText = caseSensitive ? fullText : fullText.toLowerCase();

  const results = {
    pdfPath: path.resolve(pdfPath),
    found: [],
    missing: [],
    allFound: true,
    message: "",
  };

  for (const text of textsToFind) {
    const searchFor = caseSensitive ? text : text.toLowerCase();
    if (searchText.includes(searchFor)) {
      results.found.push(text);
    } else {
      results.missing.push(text);
      results.allFound = false;
    }
  }

  results.message = results.allFound
    ? `All ${textsToFind.length} expected text(s) found in PDF`
    : `Missing ${results.missing.length} of ${textsToFind.length} expected text(s): ${results.missing.join(", ")}`;

  return results;
}

// =============================================================================
// Structure Analysis (Raw PDF Parsing)
// =============================================================================

/**
 * Analyze PDF for accessibility structure by parsing raw PDF bytes
 *
 * This provides detailed structure analysis including:
 * - Tagged PDF detection
 * - Structure tree presence
 * - Table elements and headers
 * - Scope attributes
 *
 * @param {string} pdfPath - Path to the PDF file
 * @returns {Promise<object>} Detailed accessibility analysis
 */
async function analyzePdfAccessibility(pdfPath) {
  const absolutePath = path.resolve(pdfPath);

  if (!fs.existsSync(absolutePath)) {
    throw new Error(`PDF file not found: ${absolutePath}`);
  }

  const pdfBuffer = fs.readFileSync(absolutePath);
  const pdfContent = pdfBuffer.toString("latin1");

  const analysis = {
    filePath: absolutePath,
    fileSize: pdfBuffer.length,
    isTagged: false,
    hasStructureTree: false,
    tables: [],
    metadata: {},
    rawIndicators: {
      hasMarkInfo: false,
      hasStructTreeRoot: false,
      hasTableElements: false,
      hasHeaderElements: false,
      hasTableDataElements: false,
      hasScopeAttributes: false,
    },
  };

  // Check for Tagged PDF indicators in the PDF structure

  // 1. Check for MarkInfo dictionary (indicates tagged PDF)
  if (pdfContent.includes("/MarkInfo") || pdfContent.includes("/Marked true")) {
    analysis.rawIndicators.hasMarkInfo = true;
    analysis.isTagged = true;
  }

  // 2. Check for StructTreeRoot (the accessibility structure tree)
  if (pdfContent.includes("/StructTreeRoot")) {
    analysis.rawIndicators.hasStructTreeRoot = true;
    analysis.hasStructureTree = true;
    analysis.isTagged = true;
  }

  // 3. Check for table-related structure elements
  if (pdfContent.includes("/S /Table") || pdfContent.includes("/Table")) {
    analysis.rawIndicators.hasTableElements = true;
  }

  // 4. Check for TH (table header) elements
  if (pdfContent.includes("/S /TH") || pdfContent.includes("/TH")) {
    analysis.rawIndicators.hasHeaderElements = true;
  }

  // 5. Check for TD (table data) elements
  if (pdfContent.includes("/S /TD") || pdfContent.includes("/TD")) {
    analysis.rawIndicators.hasTableDataElements = true;
  }

  // 6. Check for Scope attributes on headers
  if (pdfContent.includes("/Scope")) {
    analysis.rawIndicators.hasScopeAttributes = true;
  }

  // Build table analysis based on indicators
  if (analysis.rawIndicators.hasTableElements) {
    // Count approximate number of tables (rough estimate)
    const tableMatches = pdfContent.match(/\/S\s*\/Table/g) || [];

    analysis.tables.push({
      detected: true,
      count: tableMatches.length || 1,
      hasHeaders: analysis.rawIndicators.hasHeaderElements,
      hasScope: analysis.rawIndicators.hasScopeAttributes || false,
    });

    // For simplified API compatibility
    if (analysis.tables.length > 0 && analysis.tables[0].hasHeaders) {
      analysis.tables[0].headers = [
        {
          hasScope: analysis.rawIndicators.hasScopeAttributes || false,
        },
      ];
    }
  }

  // Extract PDF metadata if available
  try {
    // Look for Title in PDF info dict
    const titleMatch = pdfContent.match(/\/Title\s*\(([^)]+)\)/);
    if (titleMatch) {
      analysis.metadata.title = titleMatch[1];
    }

    // Look for Creator
    const creatorMatch = pdfContent.match(/\/Creator\s*\(([^)]+)\)/);
    if (creatorMatch) {
      analysis.metadata.creator = creatorMatch[1];
    }

    // Look for Producer (usually the PDF library)
    const producerMatch = pdfContent.match(/\/Producer\s*\(([^)]+)\)/);
    if (producerMatch) {
      analysis.metadata.producer = producerMatch[1];
    }
  } catch (e) {
    // Metadata extraction is best-effort
  }

  return analysis;
}

// =============================================================================
// Metadata and Structure (using pdfjs-dist)
// =============================================================================

/**
 * Get PDF metadata for accessibility verification
 *
 * @param {object} options - Options
 * @param {string} options.pdfPath - Path to the PDF file
 * @returns {Promise<object>} Document metadata
 */
async function checkPdfMetadata({ pdfPath }) {
  const doc = await loadPdf(pdfPath);
  const metadata = await doc.getMetadata();

  const info = metadata.info || {};
  const results = {
    pdfPath: path.resolve(pdfPath),
    pageCount: doc.numPages,
    metadata: {
      title: info.Title || null,
      author: info.Author || null,
      subject: info.Subject || null,
      keywords: info.Keywords || null,
      creator: info.Creator || null,
      producer: info.Producer || null,
      creationDate: info.CreationDate || null,
      modificationDate: info.ModDate || null,
      language: null, // Will try to get from catalog
    },
    accessibility: {
      hasTitle: !!info.Title,
      hasAuthor: !!info.Author,
      hasLanguage: false,
    },
    issues: [],
  };

  // Try to get language from document catalog
  try {
    const catalog = await doc.getPage(1);
    if (catalog._transport && catalog._transport._params) {
      results.metadata.language = catalog._transport._params.Lang || null;
      results.accessibility.hasLanguage = !!results.metadata.language;
    }
  } catch (e) {
    // Language extraction failed, leave as null
  }

  // Build accessibility issues list
  if (!results.accessibility.hasTitle) {
    results.issues.push("Missing document title (WCAG 2.4.2)");
  }
  if (!results.accessibility.hasLanguage) {
    results.issues.push("Missing document language (WCAG 3.1.1)");
  }

  results.message =
    results.issues.length === 0
      ? "PDF metadata meets basic accessibility requirements"
      : `PDF has ${results.issues.length} accessibility issue(s)`;

  return results;
}

/**
 * Check if PDF is tagged for accessibility
 *
 * Tagged PDFs contain structural information that helps screen readers
 * understand the document structure.
 *
 * @param {object} options - Options
 * @param {string} options.pdfPath - Path to the PDF file
 * @returns {Promise<object>} Tagging status
 */
async function checkPdfTagged({ pdfPath }) {
  const doc = await loadPdf(pdfPath);

  let markInfo = null;
  try {
    markInfo = await doc.getMarkInfo();
  } catch (e) {
    // Mark info not available
  }

  const results = {
    pdfPath: path.resolve(pdfPath),
    isTagged: markInfo?.Marked === true,
    markInfo: markInfo || null,
    message: "",
  };

  results.message = results.isTagged
    ? "PDF is tagged for accessibility"
    : "PDF is NOT tagged - screen readers may have difficulty interpreting structure";

  return results;
}

// =============================================================================
// Exported Tasks
// =============================================================================

module.exports = {
  analyzePdfAccessibility,
  checkPdfHasText,
  extractPdfTextContent,
  checkPdfTextContent,
  checkPdfMetadata,
  checkPdfTagged,
};
