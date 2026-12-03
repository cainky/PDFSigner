// Synthetic local documents only. Checks the actual rasterized signer export.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument, StandardFonts, degrees, PDFName } = require('pdf-lib');
const puppeteer = require('puppeteer');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfsigner-fidelity-'));
    const evidence = process.env.PDF_FIDELITY_EVIDENCE_DIR;
    if (evidence) { fs.mkdirSync(evidence, { recursive: true }); console.log('Evidence directory:', evidence); }
    const fixtures = [];
    for (const rotation of [0, 90]) {
        const doc = await PDFDocument.create();
        const page = doc.addPage([612, 792]);
        page.setRotation(degrees(rotation));
        const font = await doc.embedFont(StandardFonts.Helvetica);
        page.drawText('Synthetic filled form', { x: 70, y: 730, font, size: 18 });
        const field = doc.getForm().createTextField('account');
        field.setText('LOCAL FORM VALUE 4821');
        field.addToPage(page, { x: 70, y: 600, width: 300, height: 40, font });
        const check = doc.getForm().createCheckBox('confirmed');
        check.addToPage(page, { x: 70, y: 520, width: 24, height: 24 });
        check.check();
        doc.getForm().updateFieldAppearances(font);
        const file = path.join(dir, `form-${rotation}.pdf`);
        fs.writeFileSync(file, await doc.save());
        fixtures.push({ file, rotation });
    }
    const xfaDoc = await PDFDocument.create();
    xfaDoc.addPage([612, 792]);
    const xml = `<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">
      <template xmlns="http://www.xfa.org/schema/xfa-template/3.3">
        <subform name="form1" layout="tb" mergeMode="matchTemplate">
          <pageSet><pageArea name="Page1"><medium short="8.5in" long="11in"/><contentArea x="0.5in" y="0.5in" w="7.5in" h="10in"/></pageArea></pageSet>
          <subform layout="tb"><draw name="content" w="6in" h="0.5in"><font typeface="Helvetica" size="14pt"/><value><text>VISIBLE XFA VALUE 4821</text></value></draw></subform>
        </subform>
      </template><xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data/></xfa:datasets></xdp:xdp>`;
    const stream = xfaDoc.context.register(xfaDoc.context.stream(xml));
    xfaDoc.catalog.set(PDFName.of('AcroForm'), xfaDoc.context.obj({ Fields: [], XFA: stream }));
    // PDF.js activates XFA-only layout when the catalog requests rendering.
    xfaDoc.catalog.set(PDFName.of('NeedsRendering'), xfaDoc.context.obj(true));
    const xfaPath = path.join(dir, 'xfa-only.pdf');
    fs.writeFileSync(xfaPath, await xfaDoc.save({ updateFieldAppearances: false }));
    const browser = await puppeteer.launch({ headless: true });
    try {
        const page = await browser.newPage();
        await page.setViewport({ width: 1440, height: 1000 });
        await page.setRequestInterception(true);
        page.on('request', request => request.url().startsWith('https://mailer.websystems.co/')
            ? request.abort() : request.continue());
        await page.goto('http://localhost:8765/index.html', { waitUntil: 'networkidle0' });
        await page.type('#signature-input', 'Synthetic Signature');
        for (const fixture of fixtures) {
            await (await page.$('#file-input')).uploadFile(fixture.file);
            await page.waitForFunction(name => document.querySelector('#file-name').textContent.includes(name), {}, path.basename(fixture.file));
            const result = await page.evaluate(async () => {
                const source = await pdfDoc.getPage(1);
                // Match the export's 2x raster grid. Comparing native 1x glyph
                // antialiasing with downsampled 2x glyphs is a different test.
                const viewport = source.getViewport({ scale: 2 });
                const reference = document.createElement('canvas');
                reference.width = viewport.width; reference.height = viewport.height;
                await source.render({ canvasContext: reference.getContext('2d'), viewport }).promise;
                signatureCoords = { 1: [{ x: 400, y: 100, text: 'Synthetic Signature', font: 'Great Vibes', size: 24 }] };
                documentRevision++;
                saveBtn.click();
                return { width: viewport.width, height: viewport.height, reference: reference.toDataURL('image/png') };
            });
            await page.waitForFunction(() => !document.querySelector('#mail-panel').hidden && !document.querySelector('#save-btn').disabled);
            const metrics = await page.evaluate(async ({ reference, width, height }) => {
                const bytes = await (await fetch(document.querySelector('#signed-download').href)).arrayBuffer();
                const exported = await pdfjsLib.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise;
                const outputPage = await exported.getPage(1);
                const viewport = outputPage.getViewport({ scale: 2 });
                const canvas = document.createElement('canvas');
                canvas.width = viewport.width; canvas.height = viewport.height;
                await outputPage.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
                const input = document.createElement('canvas'); input.width = width; input.height = height;
                const img = new Image(); img.src = reference; await img.decode();
                input.getContext('2d').drawImage(img, 0, 0);
                const a = input.getContext('2d').getImageData(0, 0, width, height).data;
                const b = canvas.getContext('2d').getImageData(0, 0, width, height).data;
                let changed = 0, dark = 0, error = 0, pixels = 0;
                // Signature is at the bottom. Compare the filled form and all
                // existing content above it, including a rotated form.
                for (let y = 0; y < height - 360; y++) for (let x = 0; x < width; x++) {
                    const i = (y * width + x) * 4;
                    const delta = Math.abs(a[i] - b[i]) + Math.abs(a[i+1] - b[i+1]) + Math.abs(a[i+2] - b[i+2]);
                    error += delta / 3; pixels++;
                    if (a[i] < 100) { dark++; if (b[i] > 180) changed++; }
                }
                window.fidelityOutputPng = canvas.toDataURL('image/png');
                await exported.destroy();
                return { width: viewport.width, height: viewport.height, dark, lostDarkPixels: changed, meanError: error / pixels };
            }, result);
            if (evidence) {
                fs.writeFileSync(path.join(evidence, `form-${fixture.rotation}-source.png`), Buffer.from(result.reference.split(',')[1], 'base64'));
                const output = await page.evaluate(() => window.fidelityOutputPng);
                fs.writeFileSync(path.join(evidence, `form-${fixture.rotation}-output.png`), Buffer.from(output.split(',')[1], 'base64'));
            }
            assert.equal(metrics.width, result.width);
            assert.equal(metrics.height, result.height);
            assert(metrics.dark > 100, 'Fixture must contain visible filled content');
            assert(metrics.meanError < 3 && metrics.lostDarkPixels / metrics.dark < 0.02, JSON.stringify(metrics));
            console.log(`PASS filled form rotation ${fixture.rotation}:`, JSON.stringify(metrics));
        }
        const xfaBytes = Array.from(fs.readFileSync(xfaPath));
        const xfa = await page.evaluate(async bytes => {
            const doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes), enableXfa: true, isEvalSupported: false }).promise;
            const first = await doc.getPage(1);
            const viewport = first.getViewport({ scale: 1 });
            const canvas = document.createElement('canvas'); canvas.width = viewport.width; canvas.height = viewport.height;
            await first.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
            const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
            let dark = 0;
            for (let i = 0; i < data.length; i += 4) if (data[i] < 200) dark++;
            const result = { pure: doc.isPureXfa, containsValue: JSON.stringify(await first.getXfa()).includes('VISIBLE XFA VALUE 4821'), canvasDarkPixels: dark };
            await doc.destroy(); return result;
        }, xfaBytes);
        assert(xfa.pure && xfa.containsValue, 'Synthetic fixture must exercise real XFA content: ' + JSON.stringify(xfa));
        assert.equal(xfa.canvasDarkPixels, 0, 'Fixture must expose visible XFA content omitted by the canvas-only renderer');
        const retained = await page.$eval('#signed-download', e => e.href);
        await (await page.$('#file-input')).uploadFile(xfaPath);
        await page.waitForFunction(() => !document.querySelector('#status-message').textContent.startsWith('Loading'));
        assert.match(await page.$eval('#status-message', e => e.textContent), /XFA-only/);
        assert.equal(await page.$eval('#signed-download', e => e.href), retained);
        console.log('PASS XFA-only form rejected while previous signed download is retained');
    } finally {
        await browser.close();
        fs.rmSync(dir, { recursive: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
