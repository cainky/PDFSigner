// Checkout regression tests against a local mailer. No live uploads or payments.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');
const { PDFDocument } = require('pdf-lib');
const base = process.env.MAILER_BASE || 'http://localhost:3000';
if (!['localhost', '127.0.0.1'].includes(new URL(base).hostname)) throw Error('Local mailer only');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfsigner-checkout-'));
    const pdf = await PDFDocument.create();
    pdf.addPage([595, 842]);
    const bytes = Array.from(await pdf.save());
    const file = path.join(dir, 'manual.pdf');
    fs.writeFileSync(file, Buffer.from(bytes));
    const browser = await puppeteer.launch({ headless: true });
    let failures = 0;
    const check = async (name, fn) => {
        const page = await browser.newPage();
        page.setDefaultTimeout(10000);
        try { await fn(page); console.log('PASS', name); }
        catch (error) { failures++; console.error('FAIL', name, error.message); }
        finally { await page.close(); }
    };
    const upload = async page => (await page.$('input[type=file]')).uploadFile(file);
    const render = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const intercept = async (page, quote, checkout = request => request.respond({ status: 503, contentType: 'application/json', body: '{"error":"Test checkout unavailable"}' })) => {
        await page.setRequestInterception(true);
        page.on('request', request => {
            if (request.url().endsWith('/api/orders/quote')) return quote(request);
            if (request.url().endsWith('/api/orders')) return checkout(request);
            if (new URL(request.url()).origin !== new URL(base).origin) return request.abort();
            return request.continue();
        });
    };
    const priced = (request, cents = 1000) => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ pageCount: 1, amount_cents: cents }) });
    try {
        await check('Manual selection wins over a delayed signed-PDF handoff', async page => {
            await page.evaluateOnNewDocument(pdfBytes => {
                window.opener = window;
                window.postMessage = data => { if (data.type === 'pdfsigner:ready') window.pendingTransfer = data; };
                window.deliverTransfer = () => dispatchEvent(new MessageEvent('message', {
                    origin: 'https://cainky.github.io', source: window,
                    data: { type: 'pdfsigner:file', token: window.pendingTransfer.token, bytes: new Uint8Array(pdfBytes).buffer }
                }));
            }, bytes);
            await intercept(page, request => priced(request));
            await page.goto(`${base}/mailer#pdfsigner=00000000-0000-0000-0000-000000000000`);
            await page.waitForFunction(() => window.pendingTransfer);
            await upload(page);
            await page.waitForFunction(() => document.querySelector('form').textContent.includes('$10.00'));
            await page.evaluate(() => window.deliverTransfer());
            await render(page);
            const text = await page.$eval('form', e => e.textContent);
            assert(text.includes('manual.pdf') && !text.includes('signed_document.pdf'), 'Incoming file replaced the manual selection');
        });
        await check('Malformed successful quote cannot display NaN or permit checkout', async page => {
            let payload;
            await intercept(page, request => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) }));
            await page.goto(`${base}/mailer`);
            for (payload of [{}, null, { pageCount: 1, amount_cents: '2900' }, { pageCount: 0, amount_cents: 2900 }, { pageCount: 1, amount_cents: -1 }, { error: { message: 'bad' } }]) {
                const pricedResponse = page.waitForResponse(response => response.url().endsWith('/api/orders/quote'));
                await upload(page);
                await (await pricedResponse).text();
                await render(page);
                assert(!(await page.$eval('form', e => e.textContent)).includes('NaN'), 'Malformed quote displayed NaN');
                assert(await page.$('[role=alert]'), 'Malformed quote must show a usable error');
                assert(await page.$eval('button[type=submit]', e => e.disabled));
            }
        });
        await check('The same PDF can be selected again after a quote network failure', async page => {
            let quotes = 0;
            await intercept(page, request => ++quotes === 1 ? request.abort('failed') : priced(request));
            await page.goto(`${base}/mailer`);
            await upload(page);
            await page.waitForSelector('[role=alert]');
            assert.equal(await page.$eval('input[type=file]', e => e.value), '', 'File input retained its value, preventing a same-file change event');
            await upload(page);
            await page.waitForFunction(() => document.querySelector('form').textContent.includes('$10.00'));
            assert.equal(quotes, 2);
        });
        await check('A late Standard quote cannot replace the Registered quote', async page => {
            await intercept(page, () => {});
            await page.goto(`${base}/mailer`);
            const firstRequest = page.waitForRequest(request => request.url().endsWith('/api/orders/quote'));
            await upload(page);
            const first = await firstRequest;
            const secondRequest = page.waitForRequest(request => request.url().endsWith('/api/orders/quote'));
            await page.$$eval('button[aria-pressed]', buttons => buttons[2].click());
            const second = await secondRequest;
            await priced(second, 2900);
            await page.waitForFunction(() => document.querySelector('form').textContent.includes('$29.00'));
            await priced(first, 1000);
            await render(page);
            const text = await page.$eval('form', e => e.textContent);
            assert(text.includes('$29.00') && !text.includes('$10.00'));
        });
        await check('Malformed checkout success preserves the form instead of navigating away', async page => {
            await intercept(page, request => priced(request), request => request.respond({ status: 200, contentType: 'application/json', body: '{}' }));
            await page.goto(`${base}/mailer`);
            await upload(page);
            await page.waitForFunction(() => document.querySelector('form').textContent.includes('$10.00'));
            await page.type('#to1', 'Test Recipient, 123 Test Street');
            await page.type('#toc', 'Toronto');
            await page.type('#top', 'ON');
            await page.type('#topc', 'M5H 4E7');
            await page.$$eval('input[type=checkbox]', boxes => boxes.at(-1).click());
            await page.click('button[type=submit]');
            await page.waitForSelector('[role=alert]');
            assert((await page.$eval('form', e => e.textContent)).includes('manual.pdf'));
            assert.equal(new URL(page.url()).pathname, '/mailer');
            assert.equal(await page.$eval('button[type=submit]', e => e.disabled), false);
        });
        await check('Checkout locks the submitted details and restores editing after failure', async page => {
            let heldRequest;
            let notify;
            const pending = new Promise(resolve => { notify = resolve; });
            await intercept(page, request => priced(request), request => {
                heldRequest = request;
                notify();
            });
            await page.goto(`${base}/mailer`);
            await upload(page);
            await page.waitForFunction(() => document.querySelector('form').textContent.includes('$10.00'));
            await page.type('#to1', 'Test Recipient, 123 Test Street');
            await page.type('#toc', 'Toronto');
            await page.type('#top', 'ON');
            await page.type('#topc', 'M5H 4E7');
            await page.$$eval('input[type=checkbox]', boxes => boxes.at(-1).click());
            await page.click('button[type=submit]');
            await pending;
            const locked = await page.$$eval('form input, form button, form select, form textarea', controls => controls.every(control => control.matches(':disabled')));
            await heldRequest.respond({ status: 503, contentType: 'application/json', body: '{"error":"Test checkout unavailable"}' });
            await page.waitForSelector('[role=alert]');
            assert(locked, 'Checkout left the file, service or recipient editable while its older request was pending');
            assert.equal(await page.$eval('#to1', control => control.matches(':disabled')), false);
            assert((await page.$eval('form', e => e.textContent)).includes('manual.pdf'));
        });
    } finally {
        await browser.close();
        // Only remove the unique absolute directory created for this run.
        fs.rmSync(dir, { recursive: true });
    }
    if (failures) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
