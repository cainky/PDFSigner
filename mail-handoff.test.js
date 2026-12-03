// Local-only browser integration: real sender and receiver code, with test origins.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const puppeteer = require('puppeteer');
const mailer = process.env.MAILER_REPO || path.resolve(__dirname, '../websystems');
const ts = require(path.join(mailer, 'node_modules/typescript'));
const senderSource = fs.readFileSync(path.join(__dirname, 'mail-handoff.js'), 'utf8');
const receiverSource = fs.readFileSync(path.join(mailer, 'src/lib/mailer/pdfsigner-handoff.ts'), 'utf8');
const index = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const events = [];
let senderOrigin, receiverOrigin;
let receiverMode = 'normal';
let browser;
const serve = (handler) => new Promise(resolve => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(server));
});
(async () => {
    const receiver = await serve((req, res) => {
        if (req.url === '/api/pdfsigner/events') {
            let body = '';
            req.on('data', part => body += part);
            req.on('end', () => { events.push(JSON.parse(body)); res.writeHead(204, { 'Access-Control-Allow-Origin': senderOrigin }); res.end(); });
            return;
        }
        const code = ts.transpileModule(receiverSource.replace('https://cainky.github.io', senderOrigin).replace('export function', 'function'), { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }).outputText;
        res.setHeader('Content-Type', 'text/html');
        res.end(`<html><body><p id="result">Waiting</p><script>${code}
          const token = new URLSearchParams(location.hash.slice(1)).get('pdfsigner');
          const controller = new AbortController();
          receiveSignedPdf(async file => { window.accepted = true; window.received = Array.from(new Uint8Array(await file.arrayBuffer())); document.querySelector('#result').textContent = file.name; }, message => { document.querySelector('#result').textContent = message; }, controller.signal);
          if ('${receiverMode}' === 'cancel') controller.abort();
          if (window.opener) {
            const data = {type:'pdfsigner:file', token, bytes:new TextEncoder().encode('%PDF-forged').buffer};
            dispatchEvent(new MessageEvent('message', {origin:'https://evil.example', source:opener, data}));
            dispatchEvent(new MessageEvent('message', {origin:'${senderOrigin}', source:window, data}));
            dispatchEvent(new MessageEvent('message', {origin:'${senderOrigin}', source:opener, data:{...data,token:'wrong'}}));
            window.forgedRejected = !window.accepted;
          }
        </script></body></html>`);
    });
    receiverOrigin = `http://127.0.0.1:${receiver.address().port}`;
    const sender = await serve((req, res) => {
        if (req.url === '/ui.css') {
            res.setHeader('Content-Type', 'text/css');
            res.end(fs.readFileSync(path.join(__dirname, 'ui.css'), 'utf8'));
            return;
        }
        res.setHeader('Content-Type', 'text/html');
        // Use the product's rendered markup and CSS without its unrelated PDF/CDN scripts.
        const html = index.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')
            // The omitted app initializer hides its unused canvas in the empty
            // state. Do the same so it does not sit beside the empty-state paper.
            .replace('id="pdf-canvas"', 'id="pdf-canvas" class="hidden"');
        res.end(html.replace('</body>', `<script>${senderSource.replaceAll('https://mailer.websystems.co', receiverOrigin)}</script></body>`));
    });
    senderOrigin = `http://127.0.0.1:${sender.address().port}`;
    try {
        browser = await puppeteer.launch({ headless: true });
        const page = await browser.newPage();
        await page.goto(senderOrigin, { waitUntil: 'domcontentloaded' });
        const baseline = {};
        for (const width of [360, 390, 768, 1280]) {
            await page.setViewport({ width, height: 900 });
            baseline[width] = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        }
        const bytes = Array.from(Buffer.from('%PDF-1.7\nSigned test bytes\n%%EOF'));
        await page.evaluate(bytes => window.signedMail.complete(new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), 1, true), bytes);
        await page.waitForFunction(() => !document.querySelector('#mail-panel').hidden);
        const popupPromise = new Promise(resolve => page.once('popup', resolve));
        await page.click('#mail-btn');
        const popup = await popupPromise;
        await popup.waitForFunction(() => window.received);
        assert.deepEqual(await popup.evaluate(() => window.received), bytes, 'Transfer must preserve exact signed bytes');
        assert.equal(await popup.evaluate(() => window.forgedRejected), true);
        await page.waitForFunction(() => document.querySelector('#mail-status').textContent.startsWith('PDF transferred'));
        assert.equal(await popup.evaluate(() => window.opener), null);
        assert.equal(new URL(popup.url()).hash, '');
        assert.deepEqual(events, [{ event: 'signature_completed' }, { event: 'mail_clicked' }]);
        await popup.close();

        receiverMode = 'cancel';
        const cancelPopup = new Promise(resolve => page.once('popup', resolve));
        await page.click('#mail-btn');
        const cancelled = await cancelPopup;
        await page.waitForFunction(() => document.querySelector('#mail-status').textContent.includes('another PDF was selected'));
        assert.equal(await page.$eval('#mail-btn', e => e.disabled), false);
        assert.equal(await cancelled.evaluate(() => window.opener), null);
        await cancelled.close();
        receiverMode = 'normal';
        await page.evaluate(() => window.signedMail.complete(new Blob(['not a PDF']), 1, true));
        const rejectPopup = new Promise(resolve => page.once('popup', resolve));
        await page.click('#mail-btn');
        const rejected = await rejectPopup;
        await page.waitForFunction(() => document.querySelector('#mail-status').textContent.includes('could not receive'));
        assert.equal(await page.$eval('#mail-btn', e => e.disabled), false);
        assert.equal(await rejected.evaluate(() => window.opener), null);
        await rejected.close();
        await page.evaluate(bytes => window.signedMail.complete(new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), 1, true), bytes);

        // Reject forged origins and sources before a valid sender can transfer.
        const forged = await browser.newPage();
        await forged.goto(receiverOrigin + '/#pdfsigner=00000000-0000-0000-0000-000000000000');
        assert.match(await forged.$eval('#result', e => e.textContent), /signing tab is unavailable/);
        await forged.close();
        await page.evaluate(() => {
            window.open = () => null;
            document.querySelector('#mail-btn').click();
        });
        assert.match(await page.$eval('#mail-status', e => e.textContent), /blocked/);
        assert.equal(await page.$eval('#mail-btn', e => e.disabled), false);
        assert.deepEqual(await page.evaluate(async () => Array.from(new Uint8Array(await (await fetch(document.querySelector('#signed-download').href)).arrayBuffer()))), bytes);
        await page.evaluate(() => {
            const nativeTimeout = window.setTimeout;
            window.setTimeout = (fn, ms) => nativeTimeout(fn, ms === 30000 ? 10 : ms);
            window.open = () => ({ closed: false });
            document.querySelector('#mail-btn').click();
        });
        await page.waitForFunction(() => document.querySelector('#mail-status').textContent.includes('timed out'));
        assert.equal(await page.$eval('#mail-btn', e => e.disabled), false);
        await page.evaluate(() => window.signedMail.complete(new Blob(['%PDF-test']), 6, true));
        assert.equal(await page.$eval('#mail-btn', e => e.disabled), true);
        await page.evaluate(() => window.signedMail.complete(new Blob([new Uint8Array(4 * 1024 * 1024 + 1)]), 1, true));
        assert.equal(await page.$eval('#mail-btn', e => e.disabled), true);
        await page.evaluate(() => window.signedMail.complete(new Blob(['%PDF-test']), 1, false));
        assert.equal(await page.$eval('#mail-panel', e => e.hidden), true);
        await page.evaluate(() => {
            Object.defineProperty(navigator, 'globalPrivacyControl', { value: true });
            window.signedMail.complete(new Blob(['%PDF-test']), 1, true);
        });
        await page.waitForNetworkIdle({ idleTime: 50, timeout: 10000 });
        const before = events.length;
        await page.evaluate(() => document.querySelector('#mail-btn').click());
        // Local event loop round-trip after the synchronous opted-out count path.
        await page.evaluate(() => Promise.resolve());
        assert.equal(events.length, before);

        const geometry = [];
        for (const width of [360, 390, 768, 1280]) {
            await page.setViewport({ width, height: 900 });
            geometry.push(await page.evaluate(() => {
                const panel = document.querySelector('#mail-panel');
                const button = document.querySelector('#mail-btn').getBoundingClientRect();
                const link = document.querySelector('#signed-download').getBoundingClientRect();
                const rect = panel.getBoundingClientRect();
                return { width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth,
                    offenders: [...document.querySelectorAll('body *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 5).map(e => ({ id: e.id, class: e.className })),
                    panel: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                    button: { x: button.x, y: button.y, width: button.width, height: button.height },
                    download: { x: link.x, y: link.y, width: link.width, height: link.height } };
            }));
            assert(geometry.at(-1).overflow <= baseline[width], JSON.stringify(geometry.at(-1)));
            assert(geometry.at(-1).panel.x >= 0 && geometry.at(-1).panel.x + geometry.at(-1).panel.width <= width);
            assert(geometry.at(-1).button.height >= 43.99 && geometry.at(-1).download.height >= 43.99, JSON.stringify(geometry.at(-1)));
        }
        console.log('Rendered completion-panel geometry:', JSON.stringify(geometry));
        await page.evaluate(() => window.signedMail.invalidate());
        assert.equal(await page.$eval('#mail-panel', e => e.hidden), true);
        console.log('PASS exact-byte cross-origin handoff, acknowledgement, opener severing, blocked popup recovery, retained download, limits, unsigned exports, privacy opt-out and responsive completion panel');
        if (process.env.MAILER_BASE) {
            const form = await browser.newPage();
            const pdf = await require('pdf-lib').PDFDocument.create();
            pdf.addPage([595, 842]);
            const realBytes = Array.from(await pdf.save());
            await form.evaluateOnNewDocument((pdfBytes) => {
                // Observe the actual FormData before fetch. Recent Chrome
                // versions can omit multipart fields in DevTools post data.
                const originalFetch = window.fetch.bind(window);
                window.fetch = (input, init) => {
                    if (String(input).endsWith('/api/orders/quote') && init?.body instanceof FormData) {
                        window.quoteServiceLevel = init.body.get('service_level');
                    }
                    return originalFetch(input, init);
                };
                window.opener = window;
                window.postMessage = (data) => {
                    if (data.type === 'pdfsigner:ready') {
                        setTimeout(() => dispatchEvent(new MessageEvent('message', {
                            origin: 'https://cainky.github.io', source: window,
                            data: { type: 'pdfsigner:file', token: data.token, bytes: new Uint8Array(pdfBytes).buffer }
                        })), 0);
                    }
                };
            }, realBytes);
            let quotedRegistered = false;
            await form.setRequestInterception(true);
            form.on('request', async request => {
                if (request.url().endsWith('/api/orders/quote')) {
                    quotedRegistered = await form.evaluate(() => window.quoteServiceLevel === 'registered');
                    await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ pageCount: 1, amount_cents: 2900 }) });
                } else if (request.url().endsWith('/api/orders')) {
                    await request.respond({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Checkout temporarily unavailable. Your PDF is still selected.' }) });
                } else await request.continue();
            });
            await form.goto(`${process.env.MAILER_BASE}/mailer#pdfsigner=00000000-0000-0000-0000-000000000000`);
            await form.waitForFunction(() => document.querySelector('form')?.textContent.includes('Your signed PDF is selected') && document.querySelector('form')?.textContent.includes('$29.00'));
            assert(quotedRegistered);
            assert.equal(await form.$$eval('input[type=checkbox]', items => items.some(item => item.checked)), false);
            await form.type('#to1', 'Test Recipient, 123 Test Street');
            await form.type('#toc', 'Toronto');
            await form.type('#top', 'ON');
            await form.type('#topc', 'M5H 4E7');
            // Legal acknowledgement and terms require the user's own affirmative choice.
            await form.$$eval('input[type=checkbox]', items => { items[1].click(); items[2].click(); });
            await form.click('button[type=submit]');
            await form.waitForFunction(() => document.querySelector('[role=alert]')?.textContent.includes('Checkout temporarily unavailable'));
            assert(await form.evaluate(() => document.body.textContent.includes('signed_document.pdf')));
            assert.equal(await form.$eval('button[type=submit]', e => e.disabled), false);
            console.log('PASS real mailer form imports file, quotes Registered, leaves consent unchecked and retains file on checkout failure (quote and payment endpoints mocked)');
            await form.close();
        }
    } finally {
        if (browser) await browser.close();
        sender.close();
        receiver.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
