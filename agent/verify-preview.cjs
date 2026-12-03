// Optional visual integration check. Requires the existing local signer server.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const { prepareSignature, finalizeSignature } = require('./signing.cjs');
(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfsigner-agent-visual-'));
    const doc = await PDFDocument.create(), original = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    original.drawText('Synthetic original document', { x: 40, y: 700, font, size: 18 });
    const field = doc.getForm().createTextField('account'); field.setText('SYNTHETIC ACCOUNT 4821');
    field.addToPage(original, { x: 40, y: 500, width: 300, height: 35, font });
    doc.getForm().updateFieldAppearances(font);
    const input = path.join(dir, 'source.pdf'); await fs.writeFile(input, await doc.save());
    const prepared = await prepareSignature({ input_path: input, bundle_path: path.join(dir, 'bundle'), signature: { type: 'text', text: 'Synthetic Signer' }, placements: [{ page: 1, x: 100, y: 100, width: 200, height: 30 }] });
    const finalized = await finalizeSignature({ bundle_path: prepared.bundle_path, approved_digest: prepared.approval_digest, output_path: path.join(dir, 'signed.pdf'), authorization_mode: 'per_document', authorization_reference: 'Synthetic visual test fixture only' });
    const browser = await puppeteer.launch({ headless: true });
    try {
        const page = await browser.newPage();
        await page.goto('http://localhost:8765/index.html', { waitUntil: 'networkidle0' });
        const result = await page.evaluate(async ({ source, output }) => {
            async function render(bytes) {
                const doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise;
                const page = await doc.getPage(1), viewport = page.getViewport({ scale: 1 });
                const canvas = document.createElement('canvas'); canvas.width = viewport.width; canvas.height = viewport.height;
                await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
                const text = (await page.getTextContent()).items.map(item => item.str).join(' ');
                await doc.destroy(); return { canvas, text };
            }
            const a = await render(source), b = await render(output);
            const before = a.canvas.getContext('2d').getImageData(0, 0, 612, 792).data;
            const after = b.canvas.getContext('2d').getImageData(0, 0, 612, 792).data;
            let outsideError = 0, outside = 0, ink = 0;
            for (let y = 0; y < 792; y++) for (let x = 0; x < 612; x++) {
                const i = (y * 612 + x) * 4;
                if (x >= 100 && x <= 300 && y >= 662 && y <= 692) { if (after[i] < 100 && before[i] > 200) ink++; }
                else { outsideError += Math.abs(before[i] - after[i]); outside++; }
            }
            return { outsideMeanError: outsideError / outside, signatureInkPixels: ink, searchableOriginal: b.text.includes('Synthetic original document'), searchableSignature: b.text.includes('Synthetic Signer'), sourcePng: a.canvas.toDataURL(), previewPng: b.canvas.toDataURL() };
        }, { source: Array.from(await fs.readFile(input)), output: Array.from(await fs.readFile(finalized.output_path)) });
        assert(result.outsideMeanError < 0.1 && result.signatureInkPixels > 100 && result.searchableOriginal && result.searchableSignature);
        for (const [key, name] of [['sourcePng', 'source.png'], ['previewPng', 'preview.png']]) await fs.writeFile(path.join(dir, name), Buffer.from(result[key].split(',')[1], 'base64'));
        console.log(JSON.stringify({ evidence_directory: dir, outside_mean_error: result.outsideMeanError, signature_ink_pixels: result.signatureInkPixels, searchable_original: true, searchable_signature: true, output_sha256: finalized.output_sha256 }));
    } finally { await browser.close(); }
    // Retain these synthetic review artifacts for visual inspection, never user documents.
})().catch(error => { console.error('Visual verification failed:', error.message); process.exitCode = 1; });
