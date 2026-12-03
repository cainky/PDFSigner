const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument, PDFName, PDFString, StandardFonts, degrees } = require('pdf-lib');
const { inspectDocument, prepareSignature, finalizeSignature, hash } = require('../signing.cjs');
const { png, chunk } = require('./png-fixture.cjs');
const { deflateSync } = require('node:zlib');

async function fixture(t, rotation = 0) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdfsigner-agent-test-'));
    // Only this unique test-owned directory is ever removed.
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]); page.setRotation(degrees(rotation));
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Synthetic original document', { x: 40, y: 700, font });
    const field = doc.getForm().createTextField('account');
    field.setText('PRIVATE SYNTHETIC FIELD VALUE');
    field.addToPage(page, { x: 40, y: 500, width: 300, height: 30, font });
    doc.getForm().updateFieldAppearances(font);
    const bytes = Buffer.from(await doc.save());
    const input = path.join(dir, 'source.pdf'); await fs.writeFile(input, bytes);
    return { dir, input, bytes, doc };
}
function request(f, name = 'bundle') {
    return { input_path: f.input, bundle_path: path.join(f.dir, name), signature: { type: 'text', text: 'Synthetic Signer' }, placements: [{ page: 1, x: 100, y: 100, width: 200, height: 30 }] };
}
function finalize(f, prepared, output = 'signed.pdf') {
    return { bundle_path: prepared.bundle_path, approved_digest: prepared.approval_digest, output_path: path.join(f.dir, output), authorization_mode: 'per_document', authorization_reference: 'Synthetic test authorization only' };
}
const rejects = (fn, code) => assert.rejects(fn, error => error.code === code);

test('inspection exposes geometry and field names, not values; source stays unchanged', async t => {
    const f = await fixture(t);
    const result = await inspectDocument({ input_path: f.input });
    assert.equal(result.source_sha256, hash(f.bytes));
    assert.equal(result.pages[0].height, 792);
    assert.equal(result.fields[0].name, 'account');
    assert.equal(result.fields[0].widgets[0].page, 1);
    assert(!JSON.stringify(result).includes('PRIVATE SYNTHETIC FIELD VALUE'));
    assert.deepEqual(await fs.readFile(f.input), f.bytes);
});

test('prepare preserves vector content and logical field values; finalization copies exact preview bytes', async t => {
    const f = await fixture(t);
    const prepared = await prepareSignature(request(f));
    const preview = await fs.readFile(prepared.preview_path);
    const reopened = await PDFDocument.load(preview);
    assert.equal(reopened.getForm().getTextField('account').getText(), 'PRIVATE SYNTHETIC FIELD VALUE');
    assert(reopened.getPage(0).node.Contents().size() > 0);
    assert.equal(prepared.approval_digest, hash(await fs.readFile(prepared.manifest_path)));
    const result = await finalizeSignature(finalize(f, prepared));
    assert.equal(result.authorization_verified_by_server, false);
    assert.deepEqual(await fs.readFile(result.output_path), preview);
    assert.deepEqual(await fs.readFile(f.input), f.bytes);
    assert.equal((await finalizeSignature(finalize(f, prepared))).already_finalized, true);
});

test('approval fails for a wrong digest, edited manifest, changed source and changed preview', async t => {
    const f = await fixture(t);
    for (const kind of ['digest', 'manifest', 'source', 'preview']) {
        await fs.writeFile(f.input, f.bytes);
        const prepared = await prepareSignature(request(f, kind));
        const args = finalize(f, prepared, kind + '-output.pdf');
        if (kind === 'digest') args.approved_digest = '0'.repeat(64);
        if (kind === 'manifest') await fs.appendFile(prepared.manifest_path, ' ');
        if (kind === 'source') await fs.appendFile(f.input, '\n% changed');
        if (kind === 'preview') await fs.appendFile(prepared.preview_path, '\n% changed');
        await assert.rejects(() => finalizeSignature(args), error => error.code === (['digest', 'manifest'].includes(kind) ? 'APPROVAL_MISMATCH' : 'DOCUMENT_CHANGED'), 'Tamper case: ' + kind);
        await assert.rejects(fs.access(args.output_path));
    }
});

test('never replaces the source, review files, an existing bundle or a different output', async t => {
    const f = await fixture(t);
    const prepared = await prepareSignature(request(f));
    await rejects(() => prepareSignature(request(f)), 'BUNDLE_EXISTS');
    for (const output of [f.input, prepared.preview_path, prepared.manifest_path]) {
        await rejects(() => finalizeSignature({ ...finalize(f, prepared), output_path: output }), 'UNSAFE_OUTPUT');
    }
    await fs.writeFile(path.join(f.dir, 'signed.pdf'), 'existing user file');
    await rejects(() => finalizeSignature(finalize(f, prepared)), 'OUTPUT_EXISTS');
    assert.equal(await fs.readFile(path.join(f.dir, 'signed.pdf'), 'utf8'), 'existing user file');
    assert.deepEqual(await fs.readFile(f.input), f.bytes);
});

test('invalid, ambiguous and rotated placements are rejected before creating a bundle', async t => {
    const f = await fixture(t);
    for (const edit of [{ page: 2 }, { x: -1 }, { width: 1000 }, { height: 0 }, { y: NaN }, { width: Infinity }, { extra: true }]) {
        const req = request(f);
        Object.assign(req.placements[0], edit);
        await assert.rejects(prepareSignature(req));
        await assert.rejects(fs.access(req.bundle_path));
    }
    const rotated = await fixture(t, 90);
    assert.equal((await inspectDocument({ input_path: rotated.input })).pages[0].placement_supported, false);
    await rejects(() => prepareSignature(request(rotated)), 'ROTATION_UNSUPPORTED');
});

test('rejects unsupported XFA, certificate fields, malformed PDFs and unsupported text', async t => {
    const f = await fixture(t);
    for (const kind of ['xfa', 'certificate']) {
        const doc = await PDFDocument.create(); doc.addPage();
        if (kind === 'xfa') doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], XFA: doc.context.register(doc.context.stream('<xdp/>')) }));
        else {
            const field = doc.context.register(doc.context.obj({ FT: PDFName.of('Sig'), T: PDFString.of('certificate') }));
            doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [field] }));
        }
        const input = path.join(f.dir, kind + '.pdf');
        await fs.writeFile(input, await doc.save({ updateFieldAppearances: false }));
        await rejects(() => inspectDocument({ input_path: input }), kind === 'xfa' ? 'XFA_UNSUPPORTED' : 'CERTIFICATE_UNSUPPORTED');
    }
    const req = request(f);
    req.signature.text = 'Line\nbreak';
    await rejects(() => prepareSignature(req), 'INVALID_SIGNATURE');
    req.signature.text = '非 ASCII';
    await rejects(() => prepareSignature(req), 'INVALID_SIGNATURE');
    await fs.writeFile(f.input, '%PDF-broken');
    await rejects(() => inspectDocument({ input_path: f.input }), 'INVALID_PDF');
});

test('PNG signatures are hash bound, aspect fitted, and invalid dimensions rejected before decoding', async t => {
    const f = await fixture(t);
    const imagePath = path.join(f.dir, 'signature.png');
    const imageBytes = png([0, 0, 0, 255]);
    await fs.writeFile(imagePath, imageBytes);
    const req = request(f); req.signature = { type: 'png', path: imagePath };
    const prepared = await prepareSignature(req);
    const manifest = JSON.parse(await fs.readFile(prepared.manifest_path, 'utf8'));
    assert.equal(manifest.signature.image_sha256, hash(imageBytes));
    const hostile = Buffer.from(imageBytes); hostile.writeUInt32BE(100000, 16);
    await fs.writeFile(imagePath, hostile);
    await rejects(() => prepareSignature({ ...req, bundle_path: path.join(f.dir, 'bad-png') }), 'INVALID_SIGNATURE');
    // The signature is already in the approved PDF, so later changes to its
    // original asset must not change the final output.
    assert.equal((await finalizeSignature(finalize(f, prepared))).output_sha256, prepared.preview_sha256);
});

test('authorization must be explicit; unknown and missing arguments fail', async t => {
    const f = await fixture(t), prepared = await prepareSignature(request(f));
    await rejects(() => finalizeSignature({ ...finalize(f, prepared), authorization_reference: '' }), 'INVALID_APPROVAL');
    await rejects(() => finalizeSignature({ ...finalize(f, prepared), authorization_mode: 'agent_invented' }), 'INVALID_APPROVAL');
    await rejects(() => inspectDocument({ input_path: f.input, extra: 'ignored?' }), 'INVALID_ARGUMENTS');
    await rejects(() => prepareSignature({ input_path: f.input }), 'INVALID_ARGUMENTS');
});

test('visible placements use the MediaBox/CropBox intersection and reject nonstandard units', async t => {
    const f = await fixture(t);
    f.doc.getPage(0).setCropBox(-100, -100, 1000, 1000);
    await fs.writeFile(f.input, await f.doc.save());
    const req = request(f); req.placements[0].x = 700;
    await rejects(() => prepareSignature(req), 'OUT_OF_BOUNDS');
    f.doc.getPage(0).node.set(PDFName.of('UserUnit'), f.doc.context.obj(2));
    await fs.writeFile(f.input, await f.doc.save());
    assert.equal((await inspectDocument({ input_path: f.input })).pages[0].placement_supported, false);
    await rejects(() => prepareSignature(request(f)), 'USER_UNIT_UNSUPPORTED');
    f.doc.getPage(0).node.delete(PDFName.of('UserUnit'));
    f.doc.getPage(0).setCropBox(900, 900, 100, 100);
    await fs.writeFile(f.input, await f.doc.save());
    await rejects(() => prepareSignature(request(f)), 'INVALID_PAGE_GEOMETRY');
    const unselected = await PDFDocument.load(f.bytes);
    unselected.addPage([612, 792]).setCropBox(900, 900, 100, 100);
    await fs.writeFile(f.input, await unselected.save());
    await rejects(() => prepareSignature(request(f)), 'INVALID_PAGE_GEOMETRY');
});

test('file and document limits fail without creating output bundles', async t => {
    const f = await fixture(t);
    await fs.truncate(f.input, 25 * 1024 * 1024 + 1);
    await rejects(() => inspectDocument({ input_path: f.input }), 'FILE_LIMIT');
    const req = request(f);
    await rejects(() => prepareSignature(req), 'FILE_LIMIT');
    await assert.rejects(fs.access(req.bundle_path));
    const empty = path.join(f.dir, 'empty.pdf'); await fs.writeFile(empty, '');
    await rejects(() => inspectDocument({ input_path: empty }), 'INVALID_PDF');
});

test('non-local and Windows device paths are rejected before filesystem access', async t => {
    let opens = 0;
    // Never contact a share or open an actual console/device during this test.
    t.mock.method(fs, 'open', async () => { opens++; throw Error('Unexpected filesystem access'); });
    const paths = ['https://example.invalid/private.pdf', '\\\\server\\share\\private.pdf', '//server/share/private.pdf'];
    if (process.platform === 'win32') paths.push('\\\\.\\CON', '\\\\?\\C:\\private.pdf', 'C:private.pdf', 'C:/private/NUL.txt', 'C:/private/COM¹.pdf');
    for (const input_path of paths) await rejects(() => inspectDocument({ input_path }), 'INVALID_PATH');
    assert.equal(opens, 0);
});

test('Windows alternate data streams cannot be used as signed output', { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t), prepared = await prepareSignature(request(f));
    await rejects(() => finalizeSignature({ ...finalize(f, prepared), output_path: f.input + ':signed-copy' }), 'INVALID_PATH');
    assert.deepEqual(await fs.readFile(f.input), f.bytes);
});

test('an existing hard link to the review PDF is not accepted as an independent finalized output', async t => {
    const f = await fixture(t), prepared = await prepareSignature(request(f));
    const output = path.join(f.dir, 'linked-output.pdf');
    await fs.link(prepared.preview_path, output);
    await rejects(() => finalizeSignature({ ...finalize(f, prepared), output_path: output }), 'UNSAFE_OUTPUT');
});

test('partial output writes fail explicitly, preserve source and review bytes, and recover to a fresh path', async t => {
    const f = await fixture(t), prepared = await prepareSignature(request(f));
    const args = finalize(f, prepared);
    const original = fs.writeFile.bind(fs);
    const mock = t.mock.method(fs, 'writeFile', async (filename, bytes, options) => {
        if (filename === args.output_path) {
            await original(filename, bytes.subarray(0, 32), options);
            throw Object.assign(Error('Synthetic disk full'), { code: 'ENOSPC' });
        }
        return original(filename, bytes, options);
    });
    await rejects(() => finalizeSignature(args), 'WRITE_FAILED');
    mock.mock.restore();
    assert.deepEqual(await fs.readFile(f.input), f.bytes);
    assert.equal(hash(await fs.readFile(prepared.preview_path)), prepared.preview_sha256);
    await rejects(() => finalizeSignature(args), 'OUTPUT_EXISTS');
    const recovered = await finalizeSignature(finalize(f, prepared, 'recovered.pdf'));
    assert.equal(hash(await fs.readFile(recovered.output_path)), prepared.preview_sha256);
});

test('a manifest write failure cannot produce a successful or finalizable bundle', async t => {
    const f = await fixture(t), req = request(f);
    const original = fs.writeFile.bind(fs);
    const mock = t.mock.method(fs, 'writeFile', async (filename, bytes, options) => {
        if (filename === path.join(req.bundle_path, 'manifest.json')) throw Object.assign(Error('Synthetic disk full'), { code: 'ENOSPC' });
        return original(filename, bytes, options);
    });
    await rejects(() => prepareSignature(req), 'WRITE_FAILED');
    mock.mock.restore();
    assert.deepEqual(await fs.readFile(f.input), f.bytes);
    await rejects(() => finalizeSignature({ bundle_path: req.bundle_path, approved_digest: '0'.repeat(64), output_path: path.join(f.dir, 'signed.pdf'), authorization_mode: 'per_document', authorization_reference: 'Synthetic fixture only' }), 'FILE_UNAVAILABLE');
    await assert.rejects(fs.access(path.join(f.dir, 'signed.pdf')));
});

test('a matching approval hash does not make an incomplete or malformed manifest valid', async t => {
    const f = await fixture(t);
    const changes = [
        manifest => { delete manifest.placements; },
        manifest => { delete manifest.signature; },
        manifest => { manifest.signature_type = 'certificate'; },
        manifest => { manifest.created_at = 'not a date'; },
        manifest => { manifest.signature.text_sha256 = 'bad'; },
        manifest => { manifest.extra = 'unsupported'; },
        manifest => { manifest.placements[0].x = 10000; }
    ];
    for (let i = 0; i < changes.length; i++) {
        const prepared = await prepareSignature(request(f, `malformed-${i}`));
        const manifest = JSON.parse(await fs.readFile(prepared.manifest_path, 'utf8'));
        changes[i](manifest);
        const bytes = Buffer.from(JSON.stringify(manifest));
        await fs.writeFile(prepared.manifest_path, bytes);
        const args = { ...finalize(f, prepared, `malformed-${i}.pdf`), approved_digest: hash(bytes) };
        await rejects(() => finalizeSignature(args), 'INVALID_BUNDLE');
        await assert.rejects(fs.access(args.output_path));
    }
});

test('finalization checks actual PDF validity and geometry even when all hashes match', async t => {
    const f = await fixture(t);
    for (const kind of ['not-pdf', 'extra-page', 'xfa-source']) {
        await fs.writeFile(f.input, f.bytes);
        const prepared = await prepareSignature(request(f, kind));
        const manifest = JSON.parse(await fs.readFile(prepared.manifest_path, 'utf8'));
        if (kind === 'not-pdf') {
            const bytes = Buffer.from('synthetic non-PDF content');
            await fs.writeFile(prepared.preview_path, bytes); manifest.preview_sha256 = hash(bytes);
        } else if (kind === 'extra-page') {
            const doc = await PDFDocument.load(await fs.readFile(prepared.preview_path)); doc.addPage();
            const bytes = Buffer.from(await doc.save({ updateFieldAppearances: false }));
            await fs.writeFile(prepared.preview_path, bytes); manifest.preview_sha256 = hash(bytes);
        } else {
            const doc = await PDFDocument.create(); doc.addPage();
            doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], XFA: doc.context.register(doc.context.stream('<xdp/>')) }));
            const bytes = Buffer.from(await doc.save({ updateFieldAppearances: false }));
            await fs.writeFile(f.input, bytes); manifest.source_sha256 = hash(bytes);
        }
        const manifestBytes = Buffer.from(JSON.stringify(manifest)); await fs.writeFile(prepared.manifest_path, manifestBytes);
        const args = { ...finalize(f, prepared, `${kind}-output.pdf`), approved_digest: hash(manifestBytes) };
        await rejects(() => finalizeSignature(args), kind === 'not-pdf' ? 'INVALID_PDF' : kind === 'extra-page' ? 'INVALID_BUNDLE' : 'XFA_UNSUPPORTED');
        await assert.rejects(fs.access(args.output_path));
    }
});

test('concurrent finalization never reports different bytes and supports exact retries afterward', async t => {
    const f = await fixture(t), prepared = await prepareSignature(request(f));
    const args = finalize(f, prepared);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => finalizeSignature(args)));
    assert(results.some(result => result.status === 'fulfilled'));
    for (const result of results) {
        if (result.status === 'fulfilled') assert.equal(result.value.output_sha256, prepared.preview_sha256);
        else assert(['OUTPUT_EXISTS', 'FILE_CHANGED'].includes(result.reason.code));
    }
    assert.equal(hash(await fs.readFile(args.output_path)), prepared.preview_sha256);
    assert.equal((await finalizeSignature(args)).already_finalized, true);
    assert.deepEqual(await fs.readFile(f.input), f.bytes);
});

test('a retry cannot accept a partially written output while its first finalization is pending', async t => {
    const f = await fixture(t), prepared = await prepareSignature(request(f));
    const args = finalize(f, prepared);
    let begin, release, first = true;
    const started = new Promise(resolve => { begin = resolve; });
    const resume = new Promise(resolve => { release = resolve; });
    const original = fs.writeFile.bind(fs);
    const mock = t.mock.method(fs, 'writeFile', async (filename, bytes, options) => {
        if (filename === args.output_path && first) {
            first = false;
            await original(filename, bytes.subarray(0, 32), options);
            begin(); await resume;
            await fs.appendFile(filename, bytes.subarray(32));
            return;
        }
        return original(filename, bytes, options);
    });
    const pending = finalizeSignature(args);
    await started;
    try { await rejects(() => finalizeSignature(args), 'OUTPUT_EXISTS'); }
    finally { release(); await pending; mock.mock.restore(); }
    assert.equal(hash(await fs.readFile(args.output_path)), prepared.preview_sha256);
    assert.equal((await finalizeSignature(args)).already_finalized, true);
});

test('blank or effectively invisible PNGs cannot be prepared as visible signatures', async t => {
    const f = await fixture(t);
    const imagePath = path.join(f.dir, 'signature.png');
    for (const rgba of [[255, 255, 255, 255], [0, 0, 0, 0], [0, 0, 0, 1]]) {
        await fs.writeFile(imagePath, png(rgba));
        const req = request(f); req.signature = { type: 'png', path: imagePath };
        await rejects(() => prepareSignature(req), 'INVALID_SIGNATURE');
        await assert.rejects(fs.access(req.bundle_path));
    }
});

test('animation and duplicate image headers are rejected before PNG decoding', async t => {
    const f = await fixture(t), imagePath = path.join(f.dir, 'signature.png');
    let calls = 0;
    t.mock.method(PDFDocument.prototype, 'embedPng', async () => { calls++; throw Error('Decoder should not run'); });
    const oversized = Buffer.alloc(13); oversized.writeUInt32BE(100000); oversized.writeUInt32BE(100000, 4); oversized[8] = 8; oversized[9] = 6;
    for (const extra of [chunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])), chunk('IHDR', oversized), chunk('IDAT', deflateSync(Buffer.alloc(100000))), chunk('IDAT', deflateSync(Buffer.from([0])))]) {
        await fs.writeFile(imagePath, png([0, 0, 0, 255], [extra]));
        const req = request(f); req.signature = { type: 'png', path: imagePath };
        await rejects(() => prepareSignature(req), 'INVALID_SIGNATURE');
    }
    assert.equal(calls, 0, 'Unsafe metadata reached the image decoder');
});

test('valid 16-bit and Adam7 static PNG signatures remain supported', async t => {
    const f = await fixture(t), imagePath = path.join(f.dir, 'signature.png');
    const encode = (width, height, depth, interlace, raw) => {
        const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
        header[8] = depth; header[9] = 6; header[12] = interlace;
        return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
    };
    // A 3x3 Adam7 image has six nonempty scanlines, with these pixel counts
    // from the seven-pass pattern (passes 2 and 3 are empty).
    const adam7 = Buffer.concat([1, 1, 2, 1, 1, 3].map(width => Buffer.from([0, ...Array.from({ length: width }, () => [0, 0, 0, 255]).flat()])));
    const fixtures = [encode(1, 1, 16, 0, Buffer.from([0, 0, 0, 0, 0, 0, 0, 255, 255])), encode(3, 3, 8, 1, adam7)];
    for (let i = 0; i < fixtures.length; i++) {
        await fs.writeFile(imagePath, fixtures[i]);
        const req = request(f, `png-variant-${i}`); req.signature = { type: 'png', path: imagePath };
        const prepared = await prepareSignature(req);
        assert.equal(prepared.source_sha256, hash(f.bytes));
    }
});

test('unterminated PNG text metadata is rejected before unbounded decoder string scans', async t => {
    const f = await fixture(t), imagePath = path.join(f.dir, 'signature.png');
    let calls = 0;
    t.mock.method(PDFDocument.prototype, 'embedPng', async () => { calls++; throw Error('Decoder should not run'); });
    for (const extra of [chunk('tEXt', Buffer.from('missing terminator')), chunk('iTXt', Buffer.from('missing fields'))]) {
        await fs.writeFile(imagePath, png([0, 0, 0, 255], [extra]));
        const req = request(f); req.signature = { type: 'png', path: imagePath };
        await rejects(() => prepareSignature(req), 'INVALID_SIGNATURE');
    }
    assert.equal(calls, 0);
});

test('agent refuses active PDF content before creating signed review artifacts', async t => {
    const f = await fixture(t);
    for (const kind of ['javascript', 'launch', 'embedded', 'nested', 'attachment-annotation']) {
        const doc = await PDFDocument.load(f.bytes);
        if (kind === 'javascript') doc.addJavaScript('synthetic', 'app.alert("Synthetic fixture only")');
        if (kind === 'launch') doc.catalog.set(PDFName.of('OpenAction'), doc.context.obj({ S: 'Launch', F: PDFString.of('synthetic-do-not-run.exe') }));
        if (kind === 'embedded') await doc.attach(Buffer.from('Synthetic attachment'), 'fixture.txt');
        if (kind === 'nested') doc.getPages()[0].node.set(PDFName.of('AA'), doc.context.obj({ O: { S: 'JavaScript', JS: PDFString.of('void 0') } }));
        if (kind === 'attachment-annotation') {
            const attachment = doc.context.obj({ Subtype: 'FileAttachment', Rect: [40, 40, 60, 60], FS: { F: PDFString.of('synthetic.txt'), EF: {} } });
            doc.getPages()[0].node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(attachment)]));
        }
        await fs.writeFile(f.input, await doc.save());
        const req = request(f, `active-${kind}`);
        await rejects(() => inspectDocument({ input_path: f.input }), 'ACTIVE_CONTENT_UNSUPPORTED');
        await rejects(() => prepareSignature(req), 'ACTIVE_CONTENT_UNSUPPORTED');
        await assert.rejects(fs.access(req.bundle_path));
    }
});

test('reapproved hashes cannot finalize a preview containing newly inserted PDF JavaScript', async t => {
    const f = await fixture(t), prepared = await prepareSignature(request(f));
    const doc = await PDFDocument.load(await fs.readFile(prepared.preview_path));
    doc.addJavaScript('synthetic', 'void 0');
    const bytes = Buffer.from(await doc.save());
    await fs.writeFile(prepared.preview_path, bytes);
    const manifest = JSON.parse(await fs.readFile(prepared.manifest_path, 'utf8'));
    manifest.preview_sha256 = hash(bytes);
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    await fs.writeFile(prepared.manifest_path, manifestBytes);
    const args = { ...finalize(f, prepared), approved_digest: hash(manifestBytes) };
    await rejects(() => finalizeSignature(args), 'ACTIVE_CONTENT_UNSUPPORTED');
    await assert.rejects(fs.access(args.output_path));
});

test('ordinary hyperlinks and cyclic PDF references do not trigger the active-content restriction', async t => {
    const f = await fixture(t);
    const doc = await PDFDocument.load(f.bytes);
    const annotation = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [40, 40, 80, 60], A: { S: 'URI', URI: PDFString.of('https://example.com') } });
    const ref = doc.context.register(annotation);
    annotation.set(PDFName.of('P'), doc.getPages()[0].ref);
    doc.getPages()[0].node.set(PDFName.of('Annots'), doc.context.obj([ref]));
    await fs.writeFile(f.input, await doc.save());
    const prepared = await prepareSignature(request(f));
    assert.equal((await finalizeSignature(finalize(f, prepared))).output_sha256, prepared.preview_sha256);
});
