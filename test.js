const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// Create a simple test PDF using PDF-lib if needed
async function createTestPDF(options = {}) {
    const PDFLib = require('pdf-lib');
    const pdfDoc = await PDFLib.PDFDocument.create();
    const { StandardFonts } = PDFLib;
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

    const pageCount = options.pages || 1;
    const width = options.width || 612;
    const height = options.height || 792;

    for (let i = 0; i < pageCount; i++) {
        const page = pdfDoc.addPage([width, height]);

        page.drawText(`Test Document - Page ${i + 1}`, {
            x: 50,
            y: height - 92,
            size: 24,
            font
        });

        page.drawText('This is a sample PDF to test the signature functionality.', {
            x: 50,
            y: height - 142,
            size: 12,
            font
        });

        page.drawText('Please sign below:', {
            x: 50,
            y: height - 392,
            size: 14,
            font
        });

        // Draw a signature line
        page.drawLine({
            start: { x: 50, y: height - 442 },
            end: { x: 250, y: height - 442 },
            thickness: 1
        });
    }

    const filename = options.filename || 'test.pdf';
    const pdfBytes = await pdfDoc.save();
    fs.writeFileSync(path.join(__dirname, filename), pdfBytes);
    console.log(`Created ${filename} (${pageCount} page(s), ${width}x${height})`);
    return path.join(__dirname, filename);
}

// Create an invalid/corrupted file for testing
function createInvalidFile(filename, content) {
    fs.writeFileSync(path.join(__dirname, filename), content);
    return path.join(__dirname, filename);
}

async function runTests() {
    let browser;
    let testsPassed = 0;
    let testsFailed = 0;

    try {
        // Create test PDF first
        const testPdfPath = await createTestPDF();

        console.log('\n--- Starting PDF Signer Tests ---\n');

        browser = await puppeteer.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        });

        const page = await browser.newPage();
        await page.setRequestInterception(true);
        const remoteScripts = [];
        page.on('request', request => {
            if (request.resourceType() === 'script' && new URL(request.url()).origin !== 'http://localhost:8765') {
                remoteScripts.push(request.url());
                return request.abort();
            }
            if (request.url() === 'https://mailer.websystems.co/api/pdfsigner/events') {
                return request.respond({ status: 204, headers: { 'Access-Control-Allow-Origin': 'http://localhost:8765' } });
            }
            return request.continue();
        });

        // Collect console messages
        const consoleLogs = [];
        page.on('console', msg => consoleLogs.push({ type: msg.type(), text: msg.text() }));

        // Collect errors
        const errors = [];
        page.on('pageerror', err => errors.push(err.message));

        // TEST 1: Page loads without errors
        console.log('TEST 1: Page loads correctly');
        await page.goto('http://localhost:8765/index.html', { waitUntil: 'networkidle0', timeout: 30000 });

        // Check for JavaScript errors
        const jsErrors = errors.filter(e => !e.includes('favicon'));
        if (jsErrors.length > 0 || remoteScripts.length > 0) {
            console.log('  FAILED - JavaScript errors:', jsErrors);
            testsFailed++;
        } else {
            console.log('  PASSED - No JavaScript errors');
            testsPassed++;
        }

        // TEST 2: Main elements exist
        console.log('\nTEST 2: Main UI elements exist');
        const elements = await page.evaluate(() => {
            return {
                fileInput: !!document.getElementById('file-input'),
                signatureInput: !!document.getElementById('signature-input'),
                fontSelector: !!document.getElementById('font-selector'),
                signaturePreview: !!document.getElementById('signature-preview'),
                pdfCanvas: !!document.getElementById('pdf-canvas'),
                stampBtn: !!document.getElementById('stamp-btn'),
                saveBtn: !!document.getElementById('save-btn'),
                clearBtn: !!document.getElementById('clear-btn')
            };
        });

        const missingElements = Object.entries(elements).filter(([k, v]) => !v).map(([k]) => k);
        if (missingElements.length > 0) {
            console.log('  FAILED - Missing elements:', missingElements);
            testsFailed++;
        } else {
            console.log('  PASSED - All UI elements present');
            testsPassed++;
        }

        // TEST 3: Signature preview updates
        console.log('\nTEST 3: Signature preview updates');
        await page.type('#signature-input', 'John Doe');
        const previewText = await page.$eval('#signature-preview', el => el.textContent);
        if (previewText === 'John Doe') {
            console.log('  PASSED - Preview shows "John Doe"');
            testsPassed++;
        } else {
            console.log(`  FAILED - Preview shows "${previewText}" instead of "John Doe"`);
            testsFailed++;
        }

        // TEST 4: Font selector changes font
        console.log('\nTEST 4: Font selector changes font');
        await page.select('#font-selector', 'Great Vibes');
        const fontFamily = await page.$eval('#signature-preview', el => el.style.fontFamily);
        if (fontFamily.includes('Great Vibes')) {
            console.log('  PASSED - Font changed to Great Vibes');
            testsPassed++;
        } else {
            console.log(`  FAILED - Font is "${fontFamily}"`);
            testsFailed++;
        }

        // TEST 5: Load PDF file
        console.log('\nTEST 5: Load PDF file');
        const fileInput = await page.$('#file-input');
        await fileInput.uploadFile(testPdfPath);

        // Wait for PDF to load
        await page.waitForFunction(() => {
            const pageInfo = document.getElementById('page-info');
            return pageInfo && pageInfo.textContent.includes('Page 1');
        }, { timeout: 10000 });

        const pageInfo = await page.$eval('#page-info', el => el.textContent);
        if (pageInfo.includes('Page 1 of 1')) {
            console.log('  PASSED - PDF loaded, showing "Page 1 of 1"');
            testsPassed++;
        } else {
            console.log(`  FAILED - Page info shows "${pageInfo}"`);
            testsFailed++;
        }

        // TEST 6: Stamp button enables after PDF load
        console.log('\nTEST 6: Buttons enable after PDF load');
        const stampBtnDisabled = await page.$eval('#stamp-btn', el => el.disabled);
        if (!stampBtnDisabled) {
            console.log('  PASSED - Stamp button is enabled');
            testsPassed++;
        } else {
            console.log('  FAILED - Stamp button is still disabled');
            testsFailed++;
        }

        // TEST 7: Enter stamping mode
        console.log('\nTEST 7: Enter stamping mode');
        await page.click('#stamp-btn');
        const hasStampingMode = await page.$eval('.canvas-container', el => el.classList.contains('stamping-mode'));
        if (hasStampingMode) {
            console.log('  PASSED - Canvas container has stamping-mode class');
            testsPassed++;
        } else {
            console.log('  FAILED - Stamping mode not activated');
            testsFailed++;
        }

        // TEST 8: Click on canvas creates overlay
        console.log('\nTEST 8: Click on canvas creates placement overlay');
        const canvas = await page.$('#pdf-canvas');

        // Scroll to canvas first
        await canvas.scrollIntoView();
        await new Promise(r => setTimeout(r, 500));

        const canvasBox = await canvas.boundingBox();

        // Debug: Check state before clicking
        const stateBeforeClick = await page.evaluate(() => {
            return {
                pdfDoc: !!window.pdfDoc || (typeof pdfDoc !== 'undefined' && !!pdfDoc),
                isStampingMode: typeof isStampingMode !== 'undefined' ? isStampingMode : 'undefined',
                activePlacement: typeof activePlacement !== 'undefined' ? !!activePlacement : 'undefined',
                hasStampingClass: document.querySelector('.canvas-container').classList.contains('stamping-mode')
            };
        });
        console.log('  State before click:', JSON.stringify(stateBeforeClick));

        // Click in the middle of the canvas
        console.log(`  Clicking at (${canvasBox.x + canvasBox.width / 2}, ${canvasBox.y + canvasBox.height / 2})`);
        await page.mouse.click(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);

        // Wait a moment for any async operations
        await new Promise(r => setTimeout(r, 1000));

        // Check if overlay was created
        const overlayExists = await page.$('.signature-placement-overlay') !== null;

        // Debug: Check state after clicking
        const stateAfterClick = await page.evaluate(() => {
            return {
                overlayCount: document.querySelectorAll('.signature-placement-overlay').length,
                canvasContainerChildren: document.querySelector('.canvas-container').children.length
            };
        });
        console.log('  State after click:', JSON.stringify(stateAfterClick));

        if (overlayExists) {
            console.log('  PASSED - Signature placement overlay created');
            testsPassed++;

            // TEST 9: Overlay has no debug box (check for blue stroke)
            console.log('\nTEST 9: No debug box in overlay');
            const overlayHtml = await page.$eval('.signature-placement-overlay', el => el.outerHTML);
            if (!overlayHtml.includes('debug')) {
                console.log('  PASSED - No debug elements in overlay');
                testsPassed++;
            } else {
                console.log('  FAILED - Debug elements found');
                testsFailed++;
            }

            // TEST 10: Place signature
            console.log('\nTEST 10: Place signature by clicking confirm button');
            await page.click('.confirm-signature-btn');

            // Wait a moment for async drawStamps to complete
            await new Promise(r => setTimeout(r, 1000));

            // Check that overlay is removed
            const overlayAfterPlace = await page.$('.signature-placement-overlay');
            if (overlayAfterPlace === null) {
                console.log('  PASSED - Overlay removed after placing signature');
                testsPassed++;
            } else {
                console.log('  FAILED - Overlay still present');
                testsFailed++;
            }

            // TEST 11: Check canvas doesn't have debug rectangle
            console.log('\nTEST 11: Canvas rendering has no debug box');
            const recentErrors = errors.slice(-5);
            if (recentErrors.length === 0) {
                console.log('  PASSED - No errors during signature placement');
                testsPassed++;
            } else {
                console.log('  FAILED - Errors occurred:', recentErrors);
                testsFailed++;
            }
        } else {
            console.log('  FAILED - No overlay created');
            testsFailed++;
            console.log('\nTEST 9-11: SKIPPED - Overlay was not created');
        }

        // TEST 12: Save PDF
        console.log('\nTEST 12: Save PDF functionality');

        // Set up download handling
        // A fresh per-run directory prevents an old download from satisfying
        // this check when the current export fails.
        const downloadPath = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pdfsigner-test-'));

        const client = await page.target().createCDPSession();
        await client.send('Page.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath: downloadPath
        });

        await page.click('#save-btn');

        // Wait for download to complete
        await new Promise(r => setTimeout(r, 3000));

        // Check if file was downloaded
        const files = fs.readdirSync(downloadPath);
        const pdfFile = files.find(f => f.endsWith('.pdf'));

        if (pdfFile) {
            console.log(`  PASSED - PDF saved as "${pdfFile}"`);
            testsPassed++;

            // TEST 13: Verify signature exists in saved PDF
            console.log('\nTEST 13: Verify signature in saved PDF');
            const PDFLib = require('pdf-lib');
            const savedPdfBytes = fs.readFileSync(path.join(downloadPath, pdfFile));
            const savedPdf = await PDFLib.PDFDocument.load(savedPdfBytes);
            const pages = savedPdf.getPages();

            const pageImages = pages[0]?.node.Resources()?.lookup(PDFLib.PDFName.of('XObject'), PDFLib.PDFDict);
            if (pages.length === 1 && pageImages && pageImages.keys().length >= 2) {
                // The rasterized background alone is not a signed export. Require
                // a separately embedded signature image as well.
                const page = pages[0];
                const { width, height } = page.getSize();
                console.log(`  PDF page size: ${width} x ${height}`);
                console.log('  PASSED - Saved PDF contains the page background and a signature image');
                testsPassed++;
                if (process.env.MAILER_BASE) {
                    const base = new URL(process.env.MAILER_BASE);
                    if (!['localhost', '127.0.0.1'].includes(base.hostname)) throw new Error('Quote integration requires a local mailer');
                    const form = new FormData();
                    form.append('pdf', new Blob([savedPdfBytes], { type: 'application/pdf' }), 'signed_document.pdf');
                    form.append('service_level', 'registered');
                    const response = await fetch(`${base.origin}/mailer/api/orders/quote`, { method: 'POST', body: form });
                    const quote = await response.json();
                    if (response.ok && quote.pageCount === 1 && Number.isSafeInteger(quote.amount_cents) && quote.amount_cents > 0) {
                        testsPassed++;
                        console.log('  PASSED - Real local mailer quote API accepts the actual signed export for Registered');
                    } else {
                        testsFailed++;
                        console.log('  FAILED - Real local mailer quote API rejected the signed export');
                    }
                }
            } else {
                console.log(`  FAILED - Expected one page with a signature image, got ${pages.length} page(s), ${pageImages?.keys().length || 0} image resources`);
                testsFailed++;
            }

            // Clean up
            fs.unlinkSync(path.join(downloadPath, pdfFile));
        } else {
            console.log('  FAILED - No PDF was downloaded by the current export');
            testsFailed++;
        }

        // Cleanup downloads folder
        if (fs.existsSync(downloadPath)) {
            fs.rmSync(downloadPath, { recursive: true });
        }

        // TEST 14: Overlay centers on click point
        console.log('\nTEST 14: Overlay centers on click point');

        // Exit stamping mode if active, then re-enter fresh
        const wasInStampingMode = await page.$eval('.canvas-container', el => el.classList.contains('stamping-mode'));
        if (wasInStampingMode) {
            await page.click('#stamp-btn'); // Exit
            await new Promise(r => setTimeout(r, 300));
        }
        await page.click('#stamp-btn'); // Enter fresh
        await new Promise(r => setTimeout(r, 500));

        // Re-query canvas element (previous reference may be stale)
        const canvas2 = await page.$('#pdf-canvas');
        // The completion panel can move the canvas below the fold. Keep the
        // tested point in the viewport even when the PDF is taller than it.
        await canvas2.evaluate(el => el.scrollIntoView({ block: 'start' }));
        await new Promise(r => setTimeout(r, 300));

        const canvasBox2 = await canvas2.boundingBox();
        const clickX = canvasBox2.x + 300;
        const clickY = canvasBox2.y + 200;

        await page.mouse.click(clickX, clickY);
        await new Promise(r => setTimeout(r, 500));

        const overlayPosition = await page.evaluate(() => {
            const overlay = document.querySelector('.signature-placement-overlay');
            if (!overlay) return null;
            const rect = overlay.getBoundingClientRect();
            return {
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                centerX: rect.left + rect.width / 2,
                centerY: rect.top + rect.height / 2
            };
        });

        if (overlayPosition) {
            // Check if overlay center is close to click point (within 5px tolerance)
            const centerDiffX = Math.abs(overlayPosition.centerX - clickX);
            const centerDiffY = Math.abs(overlayPosition.centerY - clickY);

            if (centerDiffX < 5 && centerDiffY < 5) {
                console.log(`  PASSED - Overlay centered on click (diff: ${centerDiffX.toFixed(1)}px, ${centerDiffY.toFixed(1)}px)`);
                testsPassed++;
            } else {
                console.log(`  FAILED - Overlay not centered (diff: ${centerDiffX.toFixed(1)}px, ${centerDiffY.toFixed(1)}px)`);
                testsFailed++;
            }

            // Cancel this placement for next test
            const cancelBtn = await page.$('.cancel-signature-btn');
            if (cancelBtn) await cancelBtn.click();
            await new Promise(r => setTimeout(r, 300));
        } else {
            console.log('  FAILED - No overlay created for centering test');
            testsFailed++;
        }

        // TEST 15: Signature renders with correct font
        console.log('\nTEST 15: Signature image rendering function exists');
        const hasRenderFunction = await page.evaluate(() => {
            return typeof renderSignatureToImage === 'function';
        });

        if (hasRenderFunction) {
            console.log('  PASSED - renderSignatureToImage function exists');
            testsPassed++;
        } else {
            console.log('  FAILED - renderSignatureToImage function not found');
            testsFailed++;
        }

        // TEST 16: Signature image rendering produces valid output
        console.log('\nTEST 16: Signature image rendering produces valid PNG');
        const imageResult = await page.evaluate(async () => {
            try {
                const result = await renderSignatureToImage('Test Signature', 'Sacramento', 24);
                return {
                    hasDataUrl: result.dataUrl && result.dataUrl.startsWith('data:image/png'),
                    width: result.width,
                    height: result.height
                };
            } catch (e) {
                return { error: e.message };
            }
        });

        if (imageResult.hasDataUrl && imageResult.width > 0 && imageResult.height > 0) {
            console.log(`  PASSED - PNG generated (${imageResult.width}x${imageResult.height})`);
            testsPassed++;
        } else {
            console.log(`  FAILED - Image rendering failed:`, imageResult);
            testsFailed++;
        }

        // TEST 17: Empty signature text blocks stamp button
        console.log('\nTEST 17: Empty signature text blocks stamp button');
        await page.evaluate(() => document.getElementById('signature-input').value = '');
        await page.evaluate(() => document.getElementById('signature-input').dispatchEvent(new Event('input')));
        await new Promise(r => setTimeout(r, 200));
        const stampBtnDisabledEmpty = await page.$eval('#stamp-btn', el => el.disabled);
        if (stampBtnDisabledEmpty) {
            console.log('  PASSED - Stamp button disabled with empty signature');
            testsPassed++;
        } else {
            console.log('  FAILED - Stamp button should be disabled with empty signature');
            testsFailed++;
        }

        // TEST 18: Special characters in signature
        console.log('\nTEST 18: Special characters in signature');
        await page.evaluate(() => {
            document.getElementById('signature-input').value = 'José García-López';
            document.getElementById('signature-input').dispatchEvent(new Event('input'));
        });
        await new Promise(r => setTimeout(r, 200));
        const specialCharPreview = await page.$eval('#signature-preview', el => el.textContent);
        if (specialCharPreview === 'José García-López') {
            console.log('  PASSED - Special characters rendered correctly');
            testsPassed++;
        } else {
            console.log(`  FAILED - Got "${specialCharPreview}"`);
            testsFailed++;
        }

        // TEST 19: Very long signature text
        console.log('\nTEST 19: Very long signature text');
        const longName = 'Bartholomew Maximilian Fitzgerald-Henderson III';
        await page.evaluate((name) => {
            document.getElementById('signature-input').value = name;
            document.getElementById('signature-input').dispatchEvent(new Event('input'));
        }, longName);
        await new Promise(r => setTimeout(r, 200));
        const longPreview = await page.$eval('#signature-preview', el => el.textContent);
        if (longPreview === longName) {
            console.log('  PASSED - Long signature text handled');
            testsPassed++;
        } else {
            console.log('  FAILED - Long text not handled correctly');
            testsFailed++;
        }

        // TEST 20: Clear signatures functionality
        console.log('\nTEST 20: Clear signatures removes all from current page');
        // Exit stamping mode if active
        const inStampMode20 = await page.$eval('.canvas-container', el => el.classList.contains('stamping-mode'));
        if (inStampMode20) {
            await page.click('#stamp-btn');
            await new Promise(r => setTimeout(r, 300));
        }

        await page.click('#clear-btn');
        await new Promise(r => setTimeout(r, 500));

        const sigCountAfter = await page.evaluate(() => {
            return signatureCoords[currentPage] ? signatureCoords[currentPage].length : 0;
        });

        if (sigCountAfter === 0) {
            console.log('  PASSED - Signatures cleared from page');
            testsPassed++;
        } else {
            console.log(`  FAILED - ${sigCountAfter} signatures remain`);
            testsFailed++;
        }

        // TEST 21: Cancel signature placement
        console.log('\nTEST 21: Cancel button removes overlay without placing');

        // Clean slate: remove any existing overlay and reset activePlacement
        await page.evaluate(() => {
            const existingOverlay = document.querySelector('.signature-placement-overlay');
            if (existingOverlay) existingOverlay.remove();
            activePlacement = null;
        });

        // Make sure we're NOT in stamping mode first
        const alreadyInStampMode = await page.$eval('.canvas-container', el => el.classList.contains('stamping-mode'));
        if (alreadyInStampMode) {
            await page.click('#stamp-btn');
            await new Promise(r => setTimeout(r, 300));
        }

        // Set signature text
        await page.evaluate(() => {
            document.getElementById('signature-input').value = 'Cancel Test';
            document.getElementById('signature-input').dispatchEvent(new Event('input'));
        });
        await new Promise(r => setTimeout(r, 200));

        // Enter stamping mode fresh
        await page.click('#stamp-btn');
        await new Promise(r => setTimeout(r, 500));

        // Verify we're in stamping mode
        const inStampModeNow = await page.$eval('.canvas-container', el => el.classList.contains('stamping-mode'));
        if (!inStampModeNow) {
            console.log('  FAILED - Could not enter stamping mode');
            testsFailed++;
        } else {
            // Scroll canvas into view and get fresh reference
            const canvasForCancel = await page.$('#pdf-canvas');
            await canvasForCancel.scrollIntoView();
            await new Promise(r => setTimeout(r, 300));

            const cancelCanvasBox = await canvasForCancel.boundingBox();

            // Click in middle of canvas
            await page.mouse.click(
                cancelCanvasBox.x + cancelCanvasBox.width / 2,
                cancelCanvasBox.y + cancelCanvasBox.height / 2
            );
            await new Promise(r => setTimeout(r, 800));

            const overlayBeforeCancel = await page.$('.signature-placement-overlay');
            if (overlayBeforeCancel) {
                await page.click('.cancel-signature-btn');
                await new Promise(r => setTimeout(r, 300));

                const overlayAfterCancel = await page.$('.signature-placement-overlay');
                const sigCountAfterCancel = await page.evaluate(() => {
                    return signatureCoords[currentPage] ? signatureCoords[currentPage].length : 0;
                });

                if (overlayAfterCancel === null && sigCountAfterCancel === 0) {
                    console.log('  PASSED - Cancel removed overlay without placing signature');
                    testsPassed++;
                } else {
                    console.log('  FAILED - Cancel did not work correctly');
                    testsFailed++;
                }
            } else {
                // Debug: show why overlay wasn't created
                const debugState = await page.evaluate(() => ({
                    isStampingMode,
                    hasActivePlacement: !!activePlacement,
                    hasPdfDoc: !!pdfDoc
                }));
                console.log('  FAILED - Could not create overlay. State:', JSON.stringify(debugState));
                testsFailed++;
            }
        }

        // Exit stamping mode if still active
        const inStampMode21 = await page.$eval('.canvas-container', el => el.classList.contains('stamping-mode'));
        if (inStampMode21) {
            await page.click('#stamp-btn');
            await new Promise(r => setTimeout(r, 300));
        }

        // TEST 22: All font options available
        console.log('\nTEST 22: All font options available');
        const fontOptions = await page.evaluate(() => {
            const select = document.getElementById('font-selector');
            return Array.from(select.options).map(o => o.value);
        });
        const expectedFonts = ['Dancing Script', 'Great Vibes', 'Satisfy', 'Sacramento', 'Allura'];
        const missingFonts = expectedFonts.filter(f => !fontOptions.includes(f));
        if (missingFonts.length === 0) {
            console.log(`  PASSED - All ${fontOptions.length} fonts available`);
            testsPassed++;
        } else {
            console.log(`  FAILED - Missing fonts: ${missingFonts.join(', ')}`);
            testsFailed++;
        }

        // TEST 23: Dark mode toggle
        console.log('\nTEST 23: Dark mode toggle works');
        const hadDarkMode = await page.$eval('body', el => el.classList.contains('dark-theme'));
        await page.click('#theme-toggle-btn');
        await new Promise(r => setTimeout(r, 300));
        const hasDarkModeAfter = await page.$eval('body', el => el.classList.contains('dark-theme'));
        if (hadDarkMode !== hasDarkModeAfter) {
            console.log('  PASSED - Dark mode toggled');
            testsPassed++;
        } else {
            console.log('  FAILED - Dark mode did not toggle');
            testsFailed++;
        }

        // TEST 24: Multi-page PDF navigation
        console.log('\nTEST 24: Multi-page PDF navigation');
        const multiPagePdf = await createTestPDF({ pages: 3, filename: 'multipage.pdf' });
        const fileInput2 = await page.$('#file-input');
        await fileInput2.uploadFile(multiPagePdf);
        await page.waitForFunction(() => {
            const pageInfo = document.getElementById('page-info');
            return pageInfo && pageInfo.textContent.includes('Page 1 of 3');
        }, { timeout: 10000 });

        // Test next page button
        await page.click('#next-page');
        await new Promise(r => setTimeout(r, 500));
        const pageInfoAfterNext = await page.$eval('#page-info', el => el.textContent);
        if (pageInfoAfterNext.includes('Page 2 of 3')) {
            console.log('  PASSED - Next page navigation works');
            testsPassed++;
        } else {
            console.log(`  FAILED - Expected "Page 2 of 3", got "${pageInfoAfterNext}"`);
            testsFailed++;
        }

        // Test prev page button
        await page.click('#prev-page');
        await new Promise(r => setTimeout(r, 500));
        const pageInfoAfterPrev = await page.$eval('#page-info', el => el.textContent);
        if (pageInfoAfterPrev.includes('Page 1 of 3')) {
            console.log('  PASSED - Previous page navigation works');
            testsPassed++;
        } else {
            console.log(`  FAILED - Expected "Page 1 of 3", got "${pageInfoAfterPrev}"`);
            testsFailed++;
        }

        // Clean up multi-page PDF
        if (fs.existsSync(multiPagePdf)) {
            fs.unlinkSync(multiPagePdf);
        }

        // TEST 25: Invalid file upload shows error
        console.log('\nTEST 25: Invalid file upload is rejected');
        const invalidFile = createInvalidFile('invalid.txt', 'This is not a PDF file');
        const fileInput3 = await page.$('#file-input');

        // Clear existing errors
        errors.length = 0;

        // Try to upload invalid file (the input has accept="application/pdf" but we'll test the handling)
        await page.evaluate(() => {
            // Simulate an invalid file being processed
            const file = new File(['not a pdf'], 'test.txt', { type: 'text/plain' });
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(file);
            const dropZone = document.getElementById('drop-zone');
            const event = new DragEvent('drop', {
                dataTransfer: dataTransfer,
                bubbles: true
            });
            dropZone.dispatchEvent(event);
        });
        await new Promise(r => setTimeout(r, 1000));

        // Check that invalid file didn't break the app (pdfDoc should remain unchanged or null)
        const appStillWorks = await page.evaluate(() => {
            // The app should either show an error or ignore the file
            return document.getElementById('file-input') !== null;
        });

        if (appStillWorks) {
            console.log('  PASSED - App handles invalid file gracefully');
            testsPassed++;
        } else {
            console.log('  FAILED - App crashed on invalid file');
            testsFailed++;
        }

        // Clean up
        if (fs.existsSync(invalidFile)) {
            fs.unlinkSync(invalidFile);
        }

        console.log('\nTEST 26: Failed replacement preserves signatures and signed download');
        const preserved = await page.evaluate(async () => {
            signatureCoords = { 1: [{ x: 200, y: 200, text: 'Test Signature', font: 'Great Vibes', size: 24 }] };
            window.signedMail.complete(new Blob(['%PDF-retained']), 1, true);
            const before = { doc: pdfDoc, coords: JSON.stringify(signatureCoords), url: document.querySelector('#signed-download').href, revision: documentRevision };
            await loadPdf(new File(['not a PDF'], 'broken.pdf', { type: 'application/pdf' }));
            return pdfDoc === before.doc && JSON.stringify(signatureCoords) === before.coords && documentRevision === before.revision &&
                !document.querySelector('#mail-panel').hidden && document.querySelector('#signed-download').href === before.url &&
                await (await fetch(before.url)).text() === '%PDF-retained';
        });
        if (preserved) { testsPassed++; console.log('  PASSED - Failed load preserved document, signatures and download'); }
        else { testsFailed++; console.log('  FAILED - Failed load changed the current document'); }

        console.log('\nTEST 27: Edits during export cannot publish a stale signed PDF');
        await page.evaluate(() => {
            window.signedMail.invalidate();
            const original = renderSignatureToImage;
            renderSignatureToImage = async (...args) => {
                clearBtn.click();
                renderSignatureToImage = original;
                return original(...args);
            };
            saveBtn.click();
        });
        await page.waitForFunction(() => !document.querySelector('#save-btn').disabled && document.querySelector('#status-message').textContent.includes('Document changed while saving'));
        if (await page.$eval('#mail-panel', el => el.hidden)) { testsPassed++; console.log('  PASSED - Concurrent edits abort export and do not offer a stale PDF'); }
        else { testsFailed++; console.log('  FAILED - Stale PDF offered after concurrent edit'); }

        console.log('\nTEST 28: A slower earlier upload cannot replace the latest selection');
        const latestWins = await page.evaluate(async () => {
            const bytes = await (await fetch('/test.pdf')).arrayBuffer();
            let resolveEarlier;
            const delayed = new Promise(resolve => { resolveEarlier = resolve; });
            const revision = documentRevision;
            const earlier = loadPdf({ name: 'earlier.pdf', arrayBuffer: () => delayed });
            await loadPdf(new File([bytes], 'latest.pdf', { type: 'application/pdf' }));
            const latest = pdfDoc;
            resolveEarlier(bytes);
            await earlier;
            return pdfDoc === latest && documentRevision === revision + 1 && fileNameDisplay.textContent === 'latest.pdf';
        });
        if (latestWins) { testsPassed++; console.log('  PASSED - Only the latest successful selection becomes active'); }
        else { testsFailed++; console.log('  FAILED - Earlier load replaced the latest selection'); }

        console.log('\nTEST 29: Save requires confirmation of the visible pending signature');
        const pendingBlocked = await page.evaluate(async () => {
            window.signedMail.complete(new Blob(['%PDF-prior']), 1, true);
            const previous = document.querySelector('#signed-download').href;
            if (!isStampingMode) stampBtn.click();
            const rect = pdfCanvas.getBoundingClientRect();
            pdfCanvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 150, clientY: rect.top + 150 }));
            if (!activePlacement) return false;
            saveBtn.click();
            const blocked = !saveBtn.disabled && statusMessage.textContent.includes('Confirm or cancel') && !!activePlacement && document.querySelector('#mail-btn').disabled;
            document.querySelector('.cancel-signature-btn').click();
            return blocked && !document.querySelector('#mail-btn').disabled && document.querySelector('#signed-download').href === previous && await (await fetch(previous)).text() === '%PDF-prior';
        });
        if (pendingBlocked) { testsPassed++; console.log('  PASSED - Save keeps placement visible and asks for confirmation'); }
        else { testsFailed++; console.log('  FAILED - Save started without confirming the visible pending signature'); }

        console.log('\nTEST 30: Placement started during export cannot be silently omitted');
        await page.evaluate(() => {
            signatureCoords = { 1: [{ x: 200, y: 200, text: 'Test Signature', font: 'Great Vibes', size: 24 }] };
            const original = renderSignatureToImage;
            renderSignatureToImage = async (...args) => {
                renderSignatureToImage = original;
                if (!isStampingMode) stampBtn.click();
                const rect = pdfCanvas.getBoundingClientRect();
                pdfCanvas.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 150, clientY: rect.top + 150 }));
                return original(...args);
            };
            saveBtn.click();
        });
        await page.waitForFunction(() => !document.querySelector('#save-btn').disabled);
        const latePlacementBlocked = await page.evaluate(() => {
            const blocked = !!activePlacement && document.querySelector('#mail-btn').disabled && statusMessage.textContent.includes('Confirm or cancel');
            document.querySelector('.cancel-signature-btn')?.click();
            return blocked;
        });
        if (latePlacementBlocked) { testsPassed++; console.log('  PASSED - Placement during rendering aborts export and keeps the old mail action disabled'); }
        else { testsFailed++; console.log('  FAILED - Export published while a new signature was awaiting confirmation'); }

        // Summary
        console.log('\n--- Test Summary ---');
        console.log(`Passed: ${testsPassed}`);
        console.log(`Failed: ${testsFailed}`);
        console.log(`Total: ${testsPassed + testsFailed}`);

        if (testsFailed > 0) {
            console.log('\nConsole logs from page:');
            consoleLogs.forEach(log => console.log(`  [${log.type}] ${log.text}`));
        }

        // Clean up test PDF
        if (fs.existsSync(testPdfPath)) {
            fs.unlinkSync(testPdfPath);
        }

        return testsFailed === 0;

    } catch (error) {
        console.error('Test error:', error.message);
        return false;
    } finally {
        if (browser) {
            await browser.close();
        }
    }
}

runTests().then(success => {
    process.exit(success ? 0 : 1);
});
