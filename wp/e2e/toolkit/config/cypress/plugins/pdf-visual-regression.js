/**
 * PDF Visual Regression Tasks for Cypress
 *
 * Provides PDF-to-image conversion and visual comparison capabilities
 * for detecting layout regressions in PDF exports.
 *
 * Tasks:
 * - convertPdfToImages: Convert PDF pages to PNG images
 * - compareImages: Compare two images and return diff statistics
 * - updateBaseline: Copy an image to become the new baseline
 * - waitForPdf: Wait for a PDF file to appear in a folder
 *
 * @module pdf-visual-regression
 */
const fs = require("fs");
const path = require("path");

// Lazy-load heavy dependencies to avoid startup overhead
let pdfjs = null;
let createCanvas = null;
let pixelmatch = null;
let PNG = null;

// =============================================================================
// PDF to Image Conversion
// =============================================================================

/**
 * Initialize pdfjs-dist with canvas support for Node.js
 */
function initPdfJs() {
  if (!pdfjs) {
    pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
    const { createCanvas: cc } = require("canvas");
    createCanvas = cc;

    // Disable worker for Node.js environment
    pdfjs.GlobalWorkerOptions.workerSrc = "";
  }
}

/**
 * Convert a PDF page to a PNG image buffer
 *
 * @param {object} page - PDF.js page object
 * @param {number} scale - Render scale (default 2.0 for high DPI)
 * @returns {Promise<Buffer>} PNG image buffer
 */
async function renderPageToImage(page, scale = 2.0) {
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(viewport.width, viewport.height);
  const context = canvas.getContext("2d");

  // Create a custom canvas factory for pdfjs
  const canvasFactory = {
    create: (width, height) => {
      const c = createCanvas(width, height);
      return { canvas: c, context: c.getContext("2d") };
    },
    reset: (canvasAndContext, width, height) => {
      canvasAndContext.canvas.width = width;
      canvasAndContext.canvas.height = height;
    },
    destroy: () => {},
  };

  await page.render({
    canvasContext: context,
    viewport,
    canvasFactory,
  }).promise;

  return canvas.toBuffer("image/png");
}

/**
 * Convert PDF to PNG images
 *
 * @param {object} options - Conversion options
 * @param {string} options.pdfPath - Path to the PDF file
 * @param {string} options.outputDir - Directory to save PNG files
 * @param {number} [options.scale=2.0] - Render scale (higher = better quality)
 * @param {number} [options.page] - Specific page to convert (1-indexed), or all if omitted
 * @returns {Promise<object>} Result with paths to generated images
 */
async function convertPdfToImages({ pdfPath, outputDir, scale = 2.0, page = null }) {
  initPdfJs();

  const absolutePdfPath = path.resolve(pdfPath);
  const absoluteOutputDir = path.resolve(outputDir);

  if (!fs.existsSync(absolutePdfPath)) {
    throw new Error(`PDF file not found: ${absolutePdfPath}`);
  }

  // Ensure output directory exists
  if (!fs.existsSync(absoluteOutputDir)) {
    fs.mkdirSync(absoluteOutputDir, { recursive: true });
  }

  // Load the PDF
  const data = new Uint8Array(fs.readFileSync(absolutePdfPath));
  const doc = await pdfjs.getDocument({ data, verbosity: 0 }).promise;

  const result = {
    pdfPath: absolutePdfPath,
    pageCount: doc.numPages,
    images: [],
  };

  // Determine which pages to convert
  const pagesToConvert = page ? [page] : Array.from({ length: doc.numPages }, (_, i) => i + 1);

  for (const pageNum of pagesToConvert) {
    if (pageNum < 1 || pageNum > doc.numPages) {
      throw new Error(`Invalid page number: ${pageNum}. PDF has ${doc.numPages} pages.`);
    }

    const pdfPage = await doc.getPage(pageNum);
    const imageBuffer = await renderPageToImage(pdfPage, scale);

    // Generate output filename
    const baseName = path.basename(absolutePdfPath, ".pdf");
    const outputFileName = doc.numPages === 1
      ? `${baseName}.png`
      : `${baseName}-page-${pageNum}.png`;
    const outputPath = path.join(absoluteOutputDir, outputFileName);

    fs.writeFileSync(outputPath, imageBuffer);

    result.images.push({
      page: pageNum,
      path: outputPath,
      width: pdfPage.getViewport({ scale }).width,
      height: pdfPage.getViewport({ scale }).height,
    });
  }

  return result;
}

// =============================================================================
// Image Comparison for Visual Regression
// =============================================================================

/**
 * Initialize pixelmatch for image comparison
 */
function initPixelmatch() {
  if (!pixelmatch) {
    pixelmatch = require("pixelmatch");
    const { PNG: PNGLib } = require("pngjs");
    PNG = PNGLib;
  }
}

/**
 * Compare two PNG images and return diff statistics
 *
 * @param {object} options - Comparison options
 * @param {string} options.actualPath - Path to the actual/generated image
 * @param {string} options.baselinePath - Path to the baseline image
 * @param {string} [options.diffPath] - Path to save diff image (optional)
 * @param {number} [options.threshold=0.1] - Matching threshold (0-1)
 * @returns {Promise<object>} Comparison result
 */
async function compareImages({ actualPath, baselinePath, diffPath = null, threshold = 0.1 }) {
  initPixelmatch();

  const absoluteActualPath = path.resolve(actualPath);
  const absoluteBaselinePath = path.resolve(baselinePath);

  if (!fs.existsSync(absoluteActualPath)) {
    throw new Error(`Actual image not found: ${absoluteActualPath}`);
  }

  if (!fs.existsSync(absoluteBaselinePath)) {
    return {
      match: false,
      baselineExists: false,
      message: `Baseline not found: ${absoluteBaselinePath}. Run test with UPDATE_SNAPSHOTS=true to create it.`,
      actualPath: absoluteActualPath,
      baselinePath: absoluteBaselinePath,
    };
  }

  // Read both images
  const actualImg = PNG.sync.read(fs.readFileSync(absoluteActualPath));
  const baselineImg = PNG.sync.read(fs.readFileSync(absoluteBaselinePath));

  // Check dimensions match
  if (actualImg.width !== baselineImg.width || actualImg.height !== baselineImg.height) {
    return {
      match: false,
      baselineExists: true,
      dimensionMismatch: true,
      actual: { width: actualImg.width, height: actualImg.height },
      baseline: { width: baselineImg.width, height: baselineImg.height },
      message: `Dimension mismatch: actual ${actualImg.width}x${actualImg.height} vs baseline ${baselineImg.width}x${baselineImg.height}`,
    };
  }

  // Create diff image
  const { width, height } = actualImg;
  const diff = new PNG({ width, height });

  // Compare pixels
  const numDiffPixels = pixelmatch(
    actualImg.data,
    baselineImg.data,
    diff.data,
    width,
    height,
    { threshold }
  );

  const totalPixels = width * height;
  const diffPercentage = (numDiffPixels / totalPixels) * 100;

  // Save diff image if requested
  if (diffPath && numDiffPixels > 0) {
    const absoluteDiffPath = path.resolve(diffPath);
    const diffDir = path.dirname(absoluteDiffPath);
    if (!fs.existsSync(diffDir)) {
      fs.mkdirSync(diffDir, { recursive: true });
    }
    fs.writeFileSync(absoluteDiffPath, PNG.sync.write(diff));
  }

  return {
    match: numDiffPixels === 0,
    baselineExists: true,
    diffPixels: numDiffPixels,
    totalPixels,
    diffPercentage: diffPercentage.toFixed(4),
    dimensions: { width, height },
    diffPath: diffPath && numDiffPixels > 0 ? path.resolve(diffPath) : null,
    message: numDiffPixels === 0
      ? "Images match exactly"
      : `${numDiffPixels} pixels differ (${diffPercentage.toFixed(2)}%)`,
  };
}

/**
 * Copy file to create/update baseline
 *
 * @param {object} options - Copy options
 * @param {string} options.sourcePath - Source image path
 * @param {string} options.destPath - Destination baseline path
 * @returns {object} Result
 */
function updateBaseline({ sourcePath, destPath }) {
  const absoluteSource = path.resolve(sourcePath);
  const absoluteDest = path.resolve(destPath);

  if (!fs.existsSync(absoluteSource)) {
    throw new Error(`Source image not found: ${absoluteSource}`);
  }

  const destDir = path.dirname(absoluteDest);
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }

  fs.copyFileSync(absoluteSource, absoluteDest);

  return {
    success: true,
    sourcePath: absoluteSource,
    destPath: absoluteDest,
    message: `Baseline updated: ${absoluteDest}`,
  };
}

/**
 * Wait for a PDF file to appear in downloads folder
 *
 * @param {object} options - { folder: string, timeout?: number }
 * @returns {Promise<string>} Path to the downloaded PDF file
 */
function waitForPdf({ folder, timeout = 30000 }) {
  const absolutePath = path.resolve(folder);
  const startTime = Date.now();

  return new Promise((resolve, reject) => {
    const checkForPdf = () => {
      if (Date.now() - startTime > timeout) {
        reject(new Error(`No PDF found in ${folder} within ${timeout}ms`));
        return;
      }

      if (fs.existsSync(absolutePath)) {
        const files = fs.readdirSync(absolutePath);
        const pdfFiles = files.filter((f) => f.endsWith(".pdf"));

        if (pdfFiles.length > 0) {
          // Return the most recently modified PDF
          const sortedByTime = pdfFiles
            .map((f) => ({
              name: f,
              time: fs.statSync(path.join(absolutePath, f)).mtime.getTime(),
            }))
            .sort((a, b) => b.time - a.time);

          resolve(path.join(absolutePath, sortedByTime[0].name));
          return;
        }
      }

      setTimeout(checkForPdf, 500);
    };

    checkForPdf();
  });
}

/**
 * Clean PDF files from a folder
 *
 * @param {string} folder - Path to folder
 * @returns {null}
 */
function cleanDownloadsFolder(folder) {
  const absolutePath = path.resolve(folder);
  if (fs.existsSync(absolutePath)) {
    const files = fs.readdirSync(absolutePath);
    files.forEach((file) => {
      if (file.endsWith(".pdf")) {
        fs.unlinkSync(path.join(absolutePath, file));
      }
    });
  }
  return null;
}

// =============================================================================
// Exported Tasks
// =============================================================================

module.exports = {
  convertPdfToImages,
  compareImages,
  updateBaseline,
  waitForPdf,
  cleanDownloadsFolder,
};
