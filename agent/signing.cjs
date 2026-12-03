'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { inflateSync } = require('node:zlib');
const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFNumber, PDFSignature, StandardFonts, rgb } = require('pdf-lib');

const LIMIT = 25 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
class SigningError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new SigningError(code, message); };
function geometry(page) {
    const crop = page.getCropBox(), media = page.getMediaBox();
    const unit = page.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber)?.asNumber() ?? 1;
    const x = Math.max(crop.x, media.x), y = Math.max(crop.y, media.y);
    const right = Math.min(crop.x + crop.width, media.x + media.width);
    const top = Math.min(crop.y + crop.height, media.y + media.height);
    if (![x, y, right, top, unit].every(Number.isFinite) || right <= x || top <= y || unit <= 0) fail('INVALID_PAGE_GEOMETRY', 'The page has invalid or empty visible geometry.');
    return { visible_box: { x, y, width: right - x, height: top - y }, user_unit: unit };
}
function object(value, allowed, required = allowed) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) {
        fail('INVALID_ARGUMENTS', 'Missing or unsupported request properties.');
    }
}
function localPath(value) {
    if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f]/.test(value) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[\\/]{2}/.test(value)) {
        fail('INVALID_PATH', 'Provide an ordinary local filesystem path, not a URL, share or device path.');
    }
    const resolved = path.resolve(value);
    if (process.platform === 'win32') {
        if (/^[a-z]:($|[^\\/])/i.test(value) || /^[\\/]{2}/.test(resolved)) fail('INVALID_PATH', 'Drive-relative paths, shares and device paths are unsupported.');
        const rest = resolved.replace(/^[a-z]:/i, '');
        if (/[<>:"|?*]/.test(rest)) fail('INVALID_PATH', 'Windows device and alternate-stream paths are unsupported.');
        const components = value.replace(/^[a-z]:/i, '').split(/[\\/]/).filter(Boolean);
        for (const component of components) {
            if (component === '.' || component === '..') continue;
            const stem = component.split('.')[0].trimEnd();
            if (/[ .]$/.test(component) || /^(CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(stem)) {
                fail('INVALID_PATH', 'Reserved or ambiguous Windows path components are unsupported.');
            }
        }
    } else if (/^[a-z]:/i.test(value)) fail('INVALID_PATH', 'Use a native local filesystem path.');
    return resolved;
}
async function readFile(filename, limit = LIMIT) {
    let handle;
    try {
        handle = await fs.open(localPath(filename), 'r');
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > limit) fail('FILE_LIMIT', 'Expected a regular file within the size limit.');
        // Read at most limit+1 even if a file grows after stat.
        const bytes = Buffer.alloc(Math.min(stat.size + 1, limit + 1));
        let offset = 0;
        while (offset < bytes.length) {
            const result = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (!result.bytesRead) break;
            offset += result.bytesRead;
        }
        if (offset > limit || offset !== stat.size) fail('FILE_CHANGED', 'File size changed while reading. Retry with a stable file.');
        return bytes.subarray(0, offset);
    } catch (error) {
        if (error instanceof SigningError) throw error;
        fail('FILE_UNAVAILABLE', 'Could not read the requested local file.');
    } finally { await handle?.close(); }
}

function rejectActiveContent(doc) {
    const stack = doc.context.enumerateIndirectObjects().map(([, object]) => object);
    stack.push(doc.catalog);
    const seen = new Set();
    const actions = new Set(['JavaScript', 'Launch', 'SubmitForm', 'ImportData', 'GoToR', 'GoToE', 'Rendition', 'Movie', 'Sound', 'RichMediaExecute']);
    while (stack.length) {
        let value = stack.pop();
        if (value instanceof PDFRef) value = doc.context.lookup(value);
        if (!value || typeof value !== 'object' || seen.has(value)) continue;
        seen.add(value);
        if (seen.size > 100000) fail('OBJECT_LIMIT', 'PDF structure exceeds the local inspection budget.');
        if (value instanceof PDFStream) { stack.push(value.dict); continue; }
        if (value instanceof PDFArray) {
            const children = value.asArray();
            if (children.length + stack.length > 100000) fail('OBJECT_LIMIT', 'PDF structure exceeds the local inspection budget.');
            for (const child of children) stack.push(child);
            continue;
        }
        if (!(value instanceof PDFDict)) continue;
        const action = value.lookup(PDFName.of('S'));
        const type = value.lookup(PDFName.of('Type'));
        const subtype = value.lookup(PDFName.of('Subtype'));
        if ((action instanceof PDFName && actions.has(action.decodeText())) ||
            (type instanceof PDFName && ['EmbeddedFile', 'Filespec', 'RichMedia'].includes(type.decodeText())) ||
            (subtype instanceof PDFName && ['FileAttachment', 'RichMedia', 'Movie', 'Sound', 'Screen'].includes(subtype.decodeText())) ||
            ['JS', 'JavaScript', 'EmbeddedFiles', 'EF', 'RichMediaContent'].some(key => value.has(PDFName.of(key)))) {
            fail('ACTIVE_CONTENT_UNSUPPORTED', 'PDFs with scripts, executable actions, external file references or embedded files are unsupported. Use a checked static copy.');
        }
        for (const [, child] of value.entries()) stack.push(child);
    }
}

async function load(bytes) {
    if (bytes.subarray(0, 5).toString() !== '%PDF-') fail('INVALID_PDF', 'The input is not a supported PDF.');
    let doc;
    try { doc = await PDFDocument.load(bytes, { updateMetadata: false }); }
    catch { fail('INVALID_PDF', 'Could not read the PDF. Encrypted or damaged PDFs are unsupported.'); }
    const acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
    // getForm() removes XFA; detect it before calling that API.
    if (acro?.has(PDFName.of('XFA'))) fail('XFA_UNSUPPORTED', 'XFA forms are unsupported. Print a checked copy to PDF in your PDF viewer first.');
    rejectActiveContent(doc);
    if (doc.catalog.has(PDFName.of('Perms'))) fail('CERTIFICATE_UNSUPPORTED', 'Certified PDFs are unsupported. Preserve the original.');
    let fields;
    try { fields = doc.getForm().getFields(); }
    catch { fail('INVALID_FORM', 'Could not safely inspect the PDF form structure.'); }
    if (fields.some(field => field instanceof PDFSignature)) fail('CERTIFICATE_UNSUPPORTED', 'PDFs with certificate-signature fields are unsupported, including empty signature fields.');
    if (doc.getPageCount() < 1 || doc.getPageCount() > 100) fail('PAGE_LIMIT', 'The local agent supports 1 to 100 pages.');
    doc.getPages().forEach(geometry);
    return { doc, fields };
}

function validateManifest(manifest) {
    const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    try {
        object(manifest, ['version', 'source_path', 'source_sha256', 'preview_sha256', 'created_at', 'signature_type', 'signature', 'placements']);
        if (manifest.version !== 1 || manifest.signature_type !== 'visual_only' || typeof manifest.source_path !== 'string' || !path.isAbsolute(manifest.source_path) ||
            !digest(manifest.source_sha256) || !digest(manifest.preview_sha256) || typeof manifest.created_at !== 'string' ||
            !Number.isFinite(Date.parse(manifest.created_at)) || new Date(manifest.created_at).toISOString() !== manifest.created_at) throw Error();
        localPath(manifest.source_path);
        if (manifest.signature?.type === 'text') {
            object(manifest.signature, ['type', 'text_sha256']);
            if (!digest(manifest.signature.text_sha256)) throw Error();
        } else if (manifest.signature?.type === 'png') {
            object(manifest.signature, ['type', 'image_sha256']);
            if (!digest(manifest.signature.image_sha256)) throw Error();
        } else throw Error();
        if (!Array.isArray(manifest.placements) || manifest.placements.length < 1 || manifest.placements.length > 50) throw Error();
    } catch { fail('INVALID_BUNDLE', 'The review manifest is incomplete or unsupported. Prepare and review a fresh bundle.'); }
}

function pageGeometry(doc) {
    return doc.getPages().map(page => ({ media: page.getMediaBox(), crop: page.getCropBox(), rotation: page.getRotation().angle, unit: geometry(page).user_unit }));
}

async function inspectDocument(args) {
    object(args, ['input_path']);
    const input = localPath(args.input_path);
    const bytes = await readFile(input);
    const { doc, fields } = await load(bytes);
    const pages = doc.getPages();
    return {
        input_path: input, source_sha256: hash(bytes), signature_type: 'visual_only',
        coordinate_system: 'PDF points, bottom-left origin, unrotated page coordinates',
        pages: pages.map((page, index) => ({ page: index + 1, ...page.getSize(), rotation: page.getRotation().angle, crop_box: page.getCropBox(), ...geometry(page), placement_supported: page.getRotation().angle === 0 && geometry(page).user_unit === 1 })),
        // Names and rectangles are intentional tool results, never diagnostic logs.
        fields: fields.map(field => ({ name: field.getName(), type: field.constructor.name, widgets: field.acroField.getWidgets().map(widget => {
            const pageRef = widget.P();
            const index = pages.findIndex(page => pageRef?.toString() === page.ref.toString() || page.node.Annots()?.asArray().some(ref => doc.context.lookup(ref) === widget.dict));
            return { page: index < 0 ? null : index + 1, ...widget.getRectangle() };
        }) })),
        limits: { max_bytes: LIMIT, max_pages: 100, rotated_placement: false, encrypted: false, xfa: false, certificate_signatures: false }
    };
}

function placements(value, doc) {
    if (!Array.isArray(value) || value.length < 1 || value.length > 50) fail('INVALID_PLACEMENT', 'Provide 1 to 50 explicit placements.');
    return value.map(item => {
        object(item, ['page', 'x', 'y', 'width', 'height']);
        if (!Number.isInteger(item.page) || item.page < 1 || item.page > doc.getPageCount() || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(item[key])) || item.width <= 0 || item.height <= 0) fail('INVALID_PLACEMENT', 'Placement values must be finite, with a valid page and positive size.');
        const page = doc.getPage(item.page - 1);
        if (page.getRotation().angle !== 0) fail('ROTATION_UNSUPPORTED', 'Signature placement on rotated pages is unsupported in this version.');
        const { visible_box: box, user_unit: unit } = geometry(page);
        if (unit !== 1) fail('USER_UNIT_UNSUPPORTED', 'Signature placement requires standard PDF points (UserUnit 1).');
        if (item.x < box.x || item.y < box.y || item.x + item.width > box.x + box.width || item.y + item.height > box.y + box.height) fail('OUT_OF_BOUNDS', 'Every signature must fit entirely inside the visible crop box.');
        return { ...item };
    });
}

function validateSignaturePng(bytes) {
    if (bytes.length < 33 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.subarray(12, 16).toString() !== 'IHDR' ||
        bytes.readUInt32BE(16) < 1 || bytes.readUInt32BE(20) < 1 || bytes.readUInt32BE(16) > 4096 || bytes.readUInt32BE(20) > 4096 || bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 4194304) {
        fail('INVALID_SIGNATURE', 'Signature PNG must have valid dimensions up to 4096 per side and 4 megapixels.');
    }
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
    if (!depths[bytes[25]]?.includes(bytes[24]) || bytes[26] !== 0 || bytes[27] !== 0 || ![0, 1].includes(bytes[28])) {
        fail('INVALID_SIGNATURE', 'Signature PNG uses unsupported image encoding.');
    }
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[bytes[25]];
    const passes = bytes[28] === 0 ? [[0, 0, 1, 1]] : [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
    const scanlines = [];
    let expectedBytes = 0;
    for (const [x, y, dx, dy] of passes) {
        const passWidth = Math.max(0, Math.ceil((width - x) / dx)), rows = Math.max(0, Math.ceil((height - y) / dy));
        if (!passWidth || !rows) continue;
        const rowBytes = 1 + Math.ceil(passWidth * channels * bytes[24] / 8);
        scanlines.push({ rows, rowBytes }); expectedBytes += rows * rowBytes;
    }
    let offset = 8, hasData = false;
    const compressed = [];
    while (offset < bytes.length) {
        if (offset + 12 > bytes.length) break;
        const length = bytes.readUInt32BE(offset), type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
        const next = offset + 12 + length;
        if (next > bytes.length || !/^[A-Za-z]{4}$/.test(type) || (offset === 8 && (type !== 'IHDR' || length !== 13)) || (offset !== 8 && type === 'IHDR')) break;
        if (['acTL', 'fcTL', 'fdAT'].includes(type)) fail('INVALID_SIGNATURE', 'Animated signature PNGs are unsupported.');
        if (type === 'tEXt' || type === 'iTXt') {
            const data = bytes.subarray(offset + 8, offset + 8 + length);
            const keywordEnd = data.indexOf(0);
            if (keywordEnd < 1 || keywordEnd > 79) fail('INVALID_SIGNATURE', 'Signature PNG has invalid text metadata boundaries.');
            if (type === 'iTXt') {
                const start = keywordEnd + 1;
                const languageEnd = data.indexOf(0, start + 2);
                const translatedEnd = languageEnd < 0 ? -1 : data.indexOf(0, languageEnd + 1);
                if (start + 2 > data.length || ![0, 1].includes(data[start]) || data[start + 1] !== 0 || languageEnd < 0 || translatedEnd < 0) {
                    fail('INVALID_SIGNATURE', 'Signature PNG has invalid text metadata boundaries.');
                }
            }
        }
        if (type === 'IDAT') { hasData = true; compressed.push(bytes.subarray(offset + 8, offset + 8 + length)); }
        if (type === 'IEND') {
            if (length === 0 && next === bytes.length && hasData) {
                // Require exactly the scanline bytes for this header, including
                // filter bytes, packed samples and empty Adam7 passes.
                try {
                    const inflated = inflateSync(Buffer.concat(compressed), { maxOutputLength: expectedBytes });
                    if (inflated.length !== expectedBytes) throw Error();
                    let index = 0;
                    for (const { rows, rowBytes } of scanlines) for (let row = 0; row < rows; row++) {
                        if (inflated[index] > 4) throw Error();
                        index += rowBytes;
                    }
                }
                catch { fail('INVALID_SIGNATURE', 'Signature PNG compressed data is invalid or exceeds its image budget.'); }
                return;
            }
            break;
        }
        offset = next;
    }
    fail('INVALID_SIGNATURE', 'Signature PNG has invalid or incomplete chunk boundaries.');
}

function requireVisibleInk(image) {
    const decoded = image.embedder?.image;
    const rgb = decoded?.rgbChannel, alpha = decoded?.alphaChannel;
    const pixels = image.width * image.height;
    if (!(rgb instanceof Uint8Array) || rgb.length !== pixels * 3 || (alpha && (!(alpha instanceof Uint8Array) || alpha.length !== pixels))) {
        fail('INVALID_SIGNATURE', 'Decoded signature pixels are unavailable for validation.');
    }
    for (let i = 0; i < pixels; i++) {
        const luminance = 0.2126 * rgb[i * 3] + 0.7152 * rgb[i * 3 + 1] + 0.0722 * rgb[i * 3 + 2];
        if ((255 - luminance) * (alpha ? alpha[i] / 255 : 1) >= 16) return;
    }
    fail('INVALID_SIGNATURE', 'Signature PNG must contain visible ink on a white background.');
}

async function prepareSignature(args) {
    object(args, ['input_path', 'bundle_path', 'signature', 'placements']);
    const input = localPath(args.input_path);
    const bundle = localPath(args.bundle_path);
    const source = await readFile(input);
    const { doc } = await load(source);
    const positions = placements(args.placements, doc);
    let draw;
    let signature;
    if (args.signature?.type === 'text') {
        object(args.signature, ['type', 'text']);
        if (typeof args.signature.text !== 'string' || !args.signature.text.trim() || args.signature.text.length > 200 || /[^\x20-\x7e]/.test(args.signature.text)) fail('INVALID_SIGNATURE', 'Typed signatures require 1 to 200 printable ASCII characters. Use a PNG for other scripts.');
        const font = await doc.embedFont(StandardFonts.HelveticaOblique);
        // Advance widths do not include italic overhang or descenders. Use the
        // fixed standard font's complete AFM bounds, and fail closed if a
        // dependency change makes those metrics unavailable.
        const rawBounds = font.embedder?.font?.FontBBox;
        if (!Array.isArray(rawBounds) || rawBounds.length !== 4 || !rawBounds.every(Number.isFinite) || rawBounds[2] <= rawBounds[0] || rawBounds[3] <= rawBounds[1]) {
            fail('INVALID_SIGNATURE', 'The typed-signature font bounds are unavailable.');
        }
        const [leftBound, bottomBound, rightBound, topBound] = rawBounds.map(value => value / 1000);
        const pens = Array.from(args.signature.text).map((char, index) => font.widthOfTextAtSize(args.signature.text.slice(0, index + 1), 1) - font.widthOfTextAtSize(char, 1));
        const left = Math.min(...pens) + leftBound;
        const width = Math.max(...pens) + rightBound - left;
        const height = topBound - bottomBound;
        signature = { type: 'text', text_sha256: hash(args.signature.text) };
        draw = position => {
            const padding = 1;
            const size = Math.min((position.height - 2 * padding) / height, (position.width - 2 * padding) / width);
            if (size < 6) fail('INVALID_SIGNATURE', 'The signature box is too small for readable text.');
            doc.getPage(position.page - 1).drawText(args.signature.text, {
                x: position.x + (position.width - width * size) / 2 - left * size,
                y: position.y + (position.height - height * size) / 2 - bottomBound * size,
                size, font, color: rgb(0, 0, 0)
            });
        };
    } else if (args.signature?.type === 'png') {
        object(args.signature, ['type', 'path']);
        const imageBytes = await readFile(args.signature.path, 1024 * 1024);
        validateSignaturePng(imageBytes);
        let image;
        try { image = await doc.embedPng(imageBytes); }
        catch { fail('INVALID_SIGNATURE', 'The signature image must be a readable PNG up to 1 MB.'); }
        if (image.width > 4096 || image.height > 4096) fail('INVALID_SIGNATURE', 'Signature PNG dimensions must not exceed 4096 pixels per side.');
        requireVisibleInk(image);
        signature = { type: 'png', image_sha256: hash(imageBytes) };
        draw = position => {
            const ratio = Math.min(position.width / image.width, position.height / image.height);
            const width = image.width * ratio, height = image.height * ratio;
            doc.getPage(position.page - 1).drawImage(image, { x: position.x + (position.width - width) / 2, y: position.y + (position.height - height) / 2, width, height });
        };
    } else fail('INVALID_SIGNATURE', 'Choose an explicit text or PNG signature.');
    positions.forEach(draw);
    // Preserve vector content and existing form appearances rather than flattening.
    const preview = Buffer.from(await doc.save({ updateFieldAppearances: false }));
    if (preview.length > LIMIT) fail('FILE_LIMIT', 'Prepared output exceeds the 25 MB limit.');
    const manifest = {
        version: 1, source_path: input, source_sha256: hash(source), preview_sha256: hash(preview),
        created_at: new Date().toISOString(), signature_type: 'visual_only', signature, placements: positions
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    try { await fs.mkdir(bundle, { mode: 0o700 }); }
    catch { fail('BUNDLE_EXISTS', 'Bundle path must be a new directory with an existing parent.'); }
    try {
        await fs.writeFile(path.join(bundle, 'preview.pdf'), preview, { flag: 'wx', mode: 0o600 });
        await fs.writeFile(path.join(bundle, 'manifest.json'), manifestBytes, { flag: 'wx', mode: 0o600 });
    } catch { fail('WRITE_FAILED', 'Preparation failed while writing the new bundle. The source is unchanged; use a fresh bundle path to retry.'); }
    return {
        bundle_path: bundle, preview_path: path.join(bundle, 'preview.pdf'), manifest_path: path.join(bundle, 'manifest.json'),
        approval_digest: hash(manifestBytes), source_sha256: manifest.source_sha256, preview_sha256: manifest.preview_sha256,
        next_step: 'Show preview.pdf and manifest.json to the user. Finalize only under explicit per-document or applicable standing authorization. The digest does not authenticate a human.'
    };
}

async function finalizeSignature(args) {
    object(args, ['bundle_path', 'approved_digest', 'output_path', 'authorization_mode', 'authorization_reference']);
    if (typeof args.approved_digest !== 'string' || !/^[a-f0-9]{64}$/.test(args.approved_digest)) fail('INVALID_APPROVAL', 'Provide the exact approved manifest SHA-256 digest.');
    if (!['per_document', 'standing_authorization'].includes(args.authorization_mode) || typeof args.authorization_reference !== 'string' || !args.authorization_reference.trim() || args.authorization_reference.length > 200) fail('INVALID_APPROVAL', 'Provide an authorization mode and a concise reference to the actual user authorization.');
    const bundle = localPath(args.bundle_path), output = localPath(args.output_path);
    const manifestBytes = await readFile(path.join(bundle, 'manifest.json'), 64 * 1024);
    if (hash(manifestBytes) !== args.approved_digest) fail('APPROVAL_MISMATCH', 'The manifest differs from the approved digest. Review a fresh preparation.');
    let manifest;
    try { manifest = JSON.parse(manifestBytes.toString('utf8')); }
    catch { fail('INVALID_BUNDLE', 'The prepared manifest is invalid.'); }
    validateManifest(manifest);
    const source = await readFile(manifest.source_path);
    const preview = await readFile(path.join(bundle, 'preview.pdf'));
    if (hash(source) !== manifest.source_sha256 || hash(preview) !== manifest.preview_sha256) fail('DOCUMENT_CHANGED', 'Source or preview bytes changed after preparation. Review a fresh preparation.');
    const { doc: sourceDoc } = await load(source);
    const { doc: previewDoc } = await load(preview);
    if (JSON.stringify(pageGeometry(sourceDoc)) !== JSON.stringify(pageGeometry(previewDoc))) fail('INVALID_BUNDLE', 'Source and preview page geometry must match. Prepare a fresh review bundle.');
    try { placements(manifest.placements, sourceDoc); }
    catch { fail('INVALID_BUNDLE', 'The manifest contains unsupported signature placements. Prepare a fresh review bundle.'); }
    if ([manifest.source_path, path.join(bundle, 'preview.pdf'), path.join(bundle, 'manifest.json')].some(filename => path.resolve(filename).toLowerCase() === output.toLowerCase())) fail('UNSAFE_OUTPUT', 'Final output must be separate from the source and review bundle.');
    let repeated = false;
    try { await fs.writeFile(output, preview, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
        if (error.code !== 'EEXIST') fail('WRITE_FAILED', 'Could not write the requested output. Existing files were not replaced.');
        const stat = await fs.lstat(output, { bigint: true });
        if (!stat.isFile() || stat.isSymbolicLink()) fail('UNSAFE_OUTPUT', 'Final output must be an independent regular file.');
        for (const protectedPath of [manifest.source_path, path.join(bundle, 'preview.pdf'), path.join(bundle, 'manifest.json')]) {
            const protectedStat = await fs.stat(protectedPath, { bigint: true });
            if (stat.dev === protectedStat.dev && stat.ino === protectedStat.ino) fail('UNSAFE_OUTPUT', 'Final output must not be a hard link to the source or review bundle.');
        }
        // Exact-byte retries are safe; every different existing file is protected.
        const existing = await readFile(output);
        if (hash(existing) !== manifest.preview_sha256) fail('OUTPUT_EXISTS', 'A different file already exists at the output path.');
        repeated = true;
    }
    return {
        output_path: output, output_sha256: hash(preview), source_sha256: manifest.source_sha256,
        approved_digest: args.approved_digest, authorization_mode: args.authorization_mode,
        authorization_reference: args.authorization_reference, authorization_verified_by_server: false,
        signature_type: 'visual_only', already_finalized: repeated
    };
}

module.exports = { inspectDocument, prepareSignature, finalizeSignature, SigningError, hash, readLocalFile: readFile };
