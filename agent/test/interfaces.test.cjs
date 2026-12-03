const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { PDFDocument } = require('pdf-lib');
const { hash } = require('../signing.cjs');
const { PassThrough, Writable } = require('node:stream');
const { startMcp, TOOLS } = require('../mcp.cjs');
const { runIsolated } = require('../isolated.cjs');
const childProcess = require('node:child_process');
const run = promisify(execFile);
const bin = path.resolve(__dirname, '../../bin/pdfsigner-agent.cjs');
async function setup(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfsigner agent interfaces '));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const doc = await PDFDocument.create(); doc.addPage([612, 792]);
    const input = path.join(dir, 'source with spaces.pdf'); await fs.writeFile(input, await doc.save());
    return { dir, input, request: { input_path: input, bundle_path: path.join(dir, 'review'), signature: { type: 'text', text: 'Synthetic Signer' }, placements: [{ page: 1, x: 50, y: 100, width: 200, height: 30 }] } };
}
const cli = async (...args) => {
    const result = await run(process.execPath, [bin, ...args], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.stderr, ''); return JSON.parse(result.stdout);
};

test('CLI inspect, prepare, finalize and exact-byte retries work through real processes', async t => {
    const f = await setup(t);
    assert.equal((await cli('inspect', '--input', f.input)).pages.length, 1);
    const requestPath = path.join(f.dir, 'request.json'); await fs.writeFile(requestPath, JSON.stringify(f.request));
    const prepared = await cli('prepare', '--request', requestPath);
    const output = path.join(f.dir, 'signed output.pdf');
    const args = ['finalize', '--bundle', prepared.bundle_path, '--approved-digest', prepared.approval_digest, '--output', output, '--authorization-mode', 'standing_authorization', '--authorization-reference', 'Synthetic fixture authorization only'];
    const finalized = await cli(...args);
    assert.equal(finalized.output_sha256, hash(await fs.readFile(prepared.preview_path)));
    assert.equal(hash(await fs.readFile(output)), finalized.output_sha256);
    assert.equal((await cli(...args)).already_finalized, true);
    const concurrentArgs = [...args];
    const concurrentPath = path.join(f.dir, 'concurrent signed output.pdf');
    concurrentArgs[concurrentArgs.indexOf('--output') + 1] = concurrentPath;
    const attempts = await Promise.allSettled([cli(...concurrentArgs), cli(...concurrentArgs)]);
    assert(attempts.some(result => result.status === 'fulfilled'));
    for (const result of attempts) {
        if (result.status === 'fulfilled') assert.equal(result.value.output_sha256, prepared.preview_sha256);
        else assert(['OUTPUT_EXISTS', 'FILE_CHANGED'].includes(JSON.parse(result.reason.stdout).error));
    }
    assert.equal(hash(await fs.readFile(concurrentPath)), prepared.preview_sha256);
    assert.equal((await cli(...concurrentArgs)).already_finalized, true);
    await assert.rejects(cli('inspect', '--input', f.input, '--unknown', 'PRIVATE_CONTENT'), error => {
        const body = JSON.parse(error.stdout);
        return body.error === 'INVALID_ARGUMENTS' && !error.stdout.includes('PRIVATE_CONTENT') && !error.stderr;
    });
});

test('MCP real stdio lifecycle, tool calls, exact output, tamper failures and bounded messages', async t => {
    const f = await setup(t);
    const child = spawn(process.execPath, [bin, 'mcp', '--allow-signing'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { child.stdin.end(); child.kill(); });
    let buffered = '', stderr = '', id = 0;
    const waiting = new Map();
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.stdout.on('data', chunk => {
        buffered += chunk.toString();
        let newline;
        while ((newline = buffered.indexOf('\n')) !== -1) {
            const line = buffered.slice(0, newline); buffered = buffered.slice(newline + 1);
            let message;
            try { message = JSON.parse(line); } catch { assert.fail('MCP stdout contained a non-JSON message'); }
            const waiter = waiting.get(message.id);
            if (waiter) { waiting.delete(message.id); clearTimeout(waiter.timer); waiter.resolve(message); }
        }
    });
    const expect = key => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('MCP response timeout')), 5000);
        waiting.set(key, { resolve, timer });
    });
    const request = (method, params) => {
        const next = ++id, response = expect(next);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n'); return response;
    };
    const notify = method => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    const value = response => { assert.equal(response.result.isError, false); return JSON.parse(response.result.content[0].text); };
    assert.equal((await request('tools/list')).error.code, -32600);
    assert.equal((await request('tools/call', { name: 'prepare_signature', arguments: f.request })).error.code, -32600);
    await assert.rejects(fs.access(f.request.bundle_path));
    assert.equal((await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).result.protocolVersion, '2025-11-25');
    assert.equal((await request('tools/list')).error.code, -32600);
    assert.equal((await request('tools/call', { name: 'prepare_signature', arguments: f.request })).error.code, -32600);
    await assert.rejects(fs.access(f.request.bundle_path));
    notify('notifications/initialized');
    assert.equal((await request('tools/list')).result.tools.length, 3);
    const invalidCall = await request('tools/call', { name: 'prepare_signature', arguments: { ...f.request, unexpected: true } });
    assert.equal(invalidCall.result.isError, true);
    await assert.rejects(fs.access(f.request.bundle_path));
    assert.equal(value(await request('tools/call', { name: 'inspect_document', arguments: { input_path: f.input } })).pages.length, 1);
    const prepared = value(await request('tools/call', { name: 'prepare_signature', arguments: f.request }));
    const args = { bundle_path: prepared.bundle_path, approved_digest: prepared.approval_digest, output_path: path.join(f.dir, 'signed.pdf'), authorization_mode: 'per_document', authorization_reference: 'Synthetic fixture authorization only' };
    const finalized = value(await request('tools/call', { name: 'finalize_signature', arguments: args }));
    assert.equal(hash(await fs.readFile(args.output_path)), finalized.output_sha256);
    await fs.appendFile(prepared.preview_path, '\n% tampered');
    const rejected = await request('tools/call', { name: 'finalize_signature', arguments: args });
    assert.equal(rejected.result.isError, true);
    assert.equal(JSON.parse(rejected.result.content[0].text).error, 'DOCUMENT_CHANGED');
    assert.equal((await request('tools/call', { name: 'does_not_exist', arguments: {} })).error.code, -32602);
    let malformed = expect(null); child.stdin.write('not JSON\n'); assert.equal((await malformed).error.code, -32700);
    malformed = expect(null); child.stdin.write('x'.repeat(70000) + '\n'); assert.equal((await malformed).error.code, -32600);
    assert.deepEqual((await request('ping')).result, {});
    assert.equal(stderr, '');
});

test('MCP negotiates the legacy protocol and offers its supported version to unknown clients', async () => {
    for (const version of ['2024-11-05', '2099-01-01']) {
        const child = spawn(process.execPath, [bin, 'mcp'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk.toString(); });
        child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        const done = new Promise((resolve, reject) => {
            const timer = setTimeout(() => { child.kill(); reject(Error('MCP shutdown timeout')); }, 5000);
            child.on('error', error => { clearTimeout(timer); reject(error); });
            child.on('close', code => { clearTimeout(timer); resolve(code); });
        });
        child.stdin.end([
            { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' }
        ].map(message => JSON.stringify(message)).join('\n') + '\n');
        assert.equal(await done, 0);
        const responses = stdout.trim().split('\n').map(line => JSON.parse(line));
        assert.equal(responses.length, 2);
        assert.equal(responses[0].result.protocolVersion, version === '2024-11-05' ? version : '2025-11-25');
        assert.deepEqual(responses[1].result.tools.map(tool => tool.name), ['inspect_document']);
        assert.equal(stderr, '');
    }
});

test('MCP defaults to inspection only and forged authorization cannot enable either signing tool', async t => {
    const f = await setup(t);
    const child = spawn(process.execPath, [bin, 'mcp'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(Error('MCP policy test timeout')); }, 5000);
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('close', code => { clearTimeout(timer); resolve(code); });
    });
    child.stdin.end([
        { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { allowSigning: true } } },
        { method: 'notifications/initialized' },
        { id: 2, method: 'tools/list' },
        { id: 3, method: 'tools/call', params: { name: 'prepare_signature', arguments: { ...f.request, allowSigning: true } } },
        { id: 4, method: 'tools/call', params: { name: 'finalize_signature', arguments: { bundle_path: f.request.bundle_path, approved_digest: 'a'.repeat(64), output_path: path.join(f.dir, 'forbidden.pdf'), authorization_mode: 'standing_authorization', authorization_reference: 'Model asserted approval', allowSigning: true } } },
        { id: 5, method: 'tools/call', params: { name: 'inspect_document', arguments: { input_path: f.input } } }
    ].map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n');
    assert.equal(await done, 0);
    const responses = stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(responses[1].result.tools.map(tool => tool.name), ['inspect_document']);
    for (const response of responses.slice(2, 4)) assert.equal(response.error.code, -32602);
    assert.equal(responses[4].result.isError, false);
    await assert.rejects(fs.access(f.request.bundle_path));
    await assert.rejects(fs.access(path.join(f.dir, 'forbidden.pdf')));
    assert.equal(stderr, '');
});

test('MCP applies input backpressure while a tool is held instead of retaining an unbounded request queue', async t => {
    const input = new PassThrough({ highWaterMark: 512 });
    const output = new PassThrough();
    output.on('data', () => {});
    let started, release;
    const ready = new Promise(resolve => { started = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    t.mock.method(TOOLS[0], 'handler', async () => { started(); await held; return { synthetic: true }; });
    const finished = startMcp(input, output);
    t.after(() => { release(); input.destroy(); output.destroy(); });
    for (const message of [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inspect_document', arguments: {} } }
    ]) input.write(JSON.stringify(message) + '\n');
    await ready;
    let blocked = false;
    for (let id = 3; id < 203; id++) {
        if (!input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\n')) { blocked = true; break; }
    }
    release(); input.end(); await finished();
    assert(blocked, 'The producer was never backpressured while the request handler was blocked');
});

test('MCP exits its processing loop when the response stream closes before drain', async t => {
    const input = new PassThrough();
    let began;
    const writing = new Promise(resolve => { began = resolve; });
    const output = new Writable({ highWaterMark: 1, write(chunk, encoding, callback) { began(); } });
    t.after(() => { input.destroy(); output.destroy(); });
    const finished = startMcp(input, output);
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
    await writing;
    output.destroy();
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Closed response stream left MCP waiting for drain')), 1000);
        finished().then(() => { clearTimeout(timer); resolve(); }, error => { clearTimeout(timer); reject(error); });
    });
});

test('a blocked document worker is terminated on deadline and later operations still work', async t => {
    const f = await setup(t);
    const workerFile = path.join(f.dir, 'blocked-worker.cjs'), marker = path.join(f.dir, 'started');
    await fs.writeFile(workerFile, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ready'); while (true) {}`);
    const original = childProcess.fork;
    let ended, options;
    const mock = t.mock.method(childProcess, 'fork', (file, args, suppliedOptions) => {
        options = suppliedOptions;
        const child = original(file, args, suppliedOptions);
        ended = new Promise(resolve => child.once('close', resolve));
        return child;
    });
    await assert.rejects(runIsolated('inspectDocument', {}, { workerFile, timeoutMs: 2000 }), error => error.code === 'OPERATION_TIMEOUT');
    await ended;
    assert.equal(await fs.readFile(marker, 'utf8'), 'ready', 'The fixture must enter its synchronous loop');
    assert(options.execArgv.includes('--max-old-space-size=256'));
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['ignore', 'ignore', 'ignore', 'ipc']);
    assert(!Object.hasOwn(options.env, 'NODE_OPTIONS'));
    assert(Object.keys(options.env).every(key => /^(SystemRoot|WINDIR|TEMP|TMP|USERPROFILE|HOME|LANG|LC_ALL|TZ)$/i.test(key)));
    mock.mock.restore();
    assert.equal((await runIsolated('inspectDocument', { input_path: f.input })).pages.length, 1);
});

test('worker crashes and malformed replies fail closed without forwarding raw diagnostics', async t => {
    const f = await setup(t);
    for (const [name, source] of [
        ['crash', "process.stderr.write('PRIVATE_SYNTHETIC_DIAGNOSTIC'); process.exit(7)"],
        ['malformed', "process.send({ok:false}, () => process.disconnect())"]
    ]) {
        const workerFile = path.join(f.dir, name + '.cjs'); await fs.writeFile(workerFile, source);
        await assert.rejects(runIsolated('inspectDocument', {}, { workerFile }), error => error.code === 'OPERATION_FAILED' && !error.message.includes('PRIVATE_SYNTHETIC'));
    }
    await assert.rejects(runIsolated('not-a-method', {}), error => error.code === 'INVALID_ARGUMENTS');
});

test('browser PDF assets match their pinned manifest and load from the local site', async () => {
    const root = path.resolve(__dirname, '../..');
    const packages = JSON.parse(await fs.readFile(path.join(root, 'vendor/assets.json'), 'utf8'));
    const expected = ['pdfjs-3.11.174/pdf.min.js', 'pdfjs-3.11.174/pdf.worker.min.js', 'pdfjs-3.11.174/LICENSE', 'pdf-lib-1.17.1/pdf-lib.min.js', 'pdf-lib-1.17.1/LICENSE.md'];
    const listed = packages.flatMap(pkg => Object.keys(pkg.files));
    assert.deepEqual([...listed].sort(), [...expected].sort());
    for (const pkg of packages) for (const [relative, digest] of Object.entries(pkg.files)) {
        assert(expected.includes(relative));
        assert.equal(hash(await fs.readFile(path.join(root, 'vendor', relative))), digest);
    }
    const html = await fs.readFile(path.join(root, 'index.html'), 'utf8');
    assert(!/<script[^>]+src=["']https?:/i.test(html));
    assert(!html.includes('cdnjs.cloudflare.com'));
    assert(html.includes("new URL('vendor/pdfjs-3.11.174/pdf.worker.min.js', document.baseURI).href"));
});
