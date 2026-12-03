// Render the real app at phone, tablet and desktop widths. Local synthetic data.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const puppeteer = require('puppeteer');
const { PDFDocument } = require('pdf-lib');
(async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfsigner-layout-'));
    const source = path.join(folder, 'synthetic-layout.pdf');
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]).drawText('Synthetic layout review document', { x: 40, y: 750, size: 18 });
    await fs.writeFile(source, await doc.save());
    const browser = await puppeteer.launch({ headless: true, args: process.env.GITHUB_ACTIONS === 'true' ? ['--no-sandbox'] : [] });
    const results = [];
    try {
        const page = await browser.newPage();
        await page.evaluateOnNewDocument(() => localStorage.setItem('darkMode', 'false'));
        const auditSource = process.env.DESIGN_AUDIT_PATH ? await fs.readFile(process.env.DESIGN_AUDIT_PATH, 'utf8') : null;
        const screenshot = async name => {
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await page.screenshot({ path: path.join(folder, name), fullPage: true });
        };
        await page.setRequestInterception(true);
        page.on('request', request => request.url().startsWith('https://mailer.websystems.co/')
            ? request.respond({ status: 204, headers: { 'Access-Control-Allow-Origin': 'http://localhost:8765' } }) : request.continue());
        for (const width of [320, 360, 390, 768, 1024, 1280, 1440]) {
            await page.setViewport({ width, height: 900 });
            await page.goto('http://localhost:8765', { waitUntil: 'networkidle0' });
            await page.evaluate(() => {
                window.layoutClicks = [];
                document.addEventListener('click', event => layoutClicks.push({ id: event.target.id, cls: event.target.className }), true);
            });
            for (const state of ['empty', 'signed', 'error', 'dark']) {
                if (state === 'signed') {
                    await (await page.$('#file-input')).uploadFile(source);
                    await page.waitForFunction(() => document.querySelector('#page-info').textContent.includes('Page 1 of 1'));
                    await page.$eval('#signature-input', input => {
                        input.value = 'Synthetic Long Signature For Mobile Review';
                        input.dispatchEvent(new Event('input'));
                    });
                    await page.click('#stamp-btn');
                    await (await page.$('#pdf-canvas')).click({ offset: { x: 100, y: 150 } });
                    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                    const placement = await page.evaluate(() => {
                        const place = document.querySelector('.confirm-signature-btn').getBoundingClientRect();
                        const cancel = document.querySelector('.cancel-signature-btn').getBoundingClientRect();
                        const text = document.querySelector('.signature-text').getBoundingClientRect();
                        const box = document.querySelector('.signature-placement-overlay').getBoundingClientRect();
                        return { place: place.toJSON(), cancel: cancel.toJSON(), textWidth: text.width, boxWidth: box.width };
                    });
                    assert(placement.cancel.right <= placement.place.left, 'Cancel must not cover Place');
                    assert(placement.place.height >= 44 && placement.cancel.height >= 44);
                    assert(placement.textWidth <= placement.boxWidth, 'Long signature must fit its placement box');
                    await screenshot(`${width}-placement.png`);
                    if (width === 390) {
                        await page.focus('.confirm-signature-btn');
                        await page.keyboard.press('Enter');
                    } else await page.click('.confirm-signature-btn');
                    await page.waitForFunction(() => !activePlacement && !document.querySelector('#save-btn').disabled);
                    assert(await page.evaluate(() => !isStampingMode), 'Confirmation must end placement mode');
                    await page.waitForFunction(() => document.querySelector('[data-step="3"]').classList.contains('active'));
                    assert(await page.$eval('[data-step="3"]', step => !step.classList.contains('completed')), 'Save step must remain pending until export');
                    assert(await page.evaluate(() => Object.values(signatureCoords).some(items => items.length)), JSON.stringify(await page.evaluate(() => layoutClicks)));
                    await page.click('#save-btn');
                    await page.waitForFunction(() => !document.querySelector('#mail-panel').hidden).catch(async error => {
                        await page.screenshot({ path: path.join(folder, `${width}-failed.png`), fullPage: true });
                        console.error(JSON.stringify({ width, status: await page.$eval('#status-message', e => e.textContent), evidence_directory: folder }));
                        throw error;
                    });
                    assert(await page.$eval('[data-step="3"]', step => step.classList.contains('completed')));
                }
                if (state === 'error') await page.evaluate(() => {
                    window.open = () => null;
                    document.querySelector('#mail-btn').click();
                });
                if (state === 'dark') {
                    await page.click('#theme-toggle-btn');
                    assert(await page.$eval('body', element => element.classList.contains('dark-theme')));
                    await page.focus('#mail-panel summary');
                    await page.keyboard.press('Enter');
                    assert(await page.$eval('#mail-panel details', element => element.open), 'Optional manual upload must be keyboard accessible');
                }
                const geometry = await page.evaluate(() => ({
                    overflow: document.documentElement.scrollWidth - innerWidth,
                    elements: [...document.querySelectorAll('body *')].filter(element => {
                        const rect = element.getBoundingClientRect();
                        return rect.width && (rect.right > innerWidth + 1 || rect.left < -1);
                    }).slice(0, 8).map(element => ({ tag: element.tagName, id: element.id, class: element.className })),
                    mailButtonHeight: document.querySelector('#mail-btn').getBoundingClientRect().height
                }));
                results.push({ width, state, ...geometry });
                if (auditSource) {
                    const audit = await page.evaluate(auditSource);
                    assert(!audit.horizontalOverflow);
                    console.log(JSON.stringify({ audit: { width, state, unnamedControls: audit.unnamedControls, smallTargets: audit.smallTargets } }));
                }
                await screenshot(`${width}-${state}.png`);
            }
        }
        console.log(JSON.stringify({ evidence_directory: folder, results }));
        for (const result of results) {
            assert(result.overflow <= 1, `Horizontal overflow at ${result.width}px in ${result.state}`);
            if (result.state !== 'empty') assert(result.mailButtonHeight >= 44);
        }
    } finally { await browser.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
