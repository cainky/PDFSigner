// Rendered regression for italic overhang and descenders near page edges.
// Synthetic text only; requires the existing local port 8765 signer server.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');
const { PDFDocument } = require('pdf-lib');
const { prepareSignature } = require('./signing.cjs');
(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfsigner-placement-'));
    const doc = await PDFDocument.create(); doc.addPage([300, 300]);
    const input = path.join(dir, 'source.pdf'); await fs.writeFile(input, await doc.save());
    const cases = [
        { text: 'gyp', x: 100, y: 100, width: 100, height: 30 },
        { text: 'fff', x: 100, y: 100, width: 25, height: 30 },
        { text: '/', x: 100, y: 100, width: 12, height: 30 },
        { text: 'j', x: 100, y: 100, width: 20, height: 30 },
        { text: 'j', x: 100, y: 0, width: 20, height: 30 }
    ];
    const inputs = [];
    for (let i = 0; i < cases.length; i++) {
        const { text, ...box } = cases[i];
        const prepared = await prepareSignature({ input_path: input, bundle_path: path.join(dir, `bundle-${i}`), signature: { type: 'text', text }, placements: [{ page: 1, ...box }] });
        inputs.push({ box, bytes: Array.from(await fs.readFile(prepared.preview_path)) });
    }
    const browser = await puppeteer.launch({ headless: true, args: process.env.GITHUB_ACTIONS === 'true' ? ['--no-sandbox'] : [] });
    try {
        const page = await browser.newPage();
        await page.goto('http://localhost:8765/index.html', { waitUntil: 'networkidle0' });
        const results = await page.evaluate(async inputs => {
            const results = [];
            for (const { bytes, box } of inputs) {
                const doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise;
                const page = await doc.getPage(1), viewport = page.getViewport({ scale: 4 });
                const canvas = document.createElement('canvas'); canvas.width = viewport.width; canvas.height = viewport.height;
                const ctx = canvas.getContext('2d'); await page.render({ canvasContext: ctx, viewport }).promise;
                const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                let ink = 0, outside = 0;
                for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
                    if (pixels[(y * canvas.width + x) * 4] >= 100) continue;
                    ink++;
                    const px = (x + 0.5) / 4, py = (canvas.height - y - 0.5) / 4;
                    if (px < box.x || px > box.x + box.width || py < box.y || py > box.y + box.height) outside++;
                }
                results.push({ ink, outside, png: canvas.toDataURL() });
                await doc.destroy();
            }
            return results;
        }, inputs);
        for (let i = 0; i < results.length; i++) await fs.writeFile(path.join(dir, `case-${i}.png`), Buffer.from(results[i].png.split(',')[1], 'base64'));
        console.log(JSON.stringify({ evidence_directory: dir, cases: results.map(({ ink, outside }) => ({ ink, outside })) }));
        for (const result of results) { assert(result.ink > 10); assert.equal(result.outside, 0, 'Signature ink must stay inside its approved rectangle'); }
        assert.equal(results[3].ink, results[4].ink, 'Moving the same mark to the page edge must not clip its descender');
    } finally { await browser.close(); }
})().catch(error => { console.error('Placement verification failed:', error.message); process.exitCode = 1; });
