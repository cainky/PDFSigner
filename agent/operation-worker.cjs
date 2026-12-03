'use strict';
// Raw parser diagnostics never reach the host or an application log.
console.log = console.warn = console.error = () => {};
const { inspectDocument, prepareSignature, finalizeSignature, SigningError } = require('./signing.cjs');
const methods = { inspectDocument, prepareSignature, finalizeSignature };
if (typeof process.send !== 'function') process.exit(1);
process.once('message', async request => {
    let reply;
    try {
        if (!request || !Object.hasOwn(methods, request.method)) throw new SigningError('INVALID_ARGUMENTS', 'Unsupported local operation.');
        reply = { ok: true, value: await methods[request.method](request.args) };
        if (Buffer.byteLength(JSON.stringify(reply)) > 2 * 1024 * 1024) throw new SigningError('RESULT_LIMIT', 'The inspection result exceeds the local response budget.');
    } catch (error) {
        reply = { ok: false, error: {
            code: error instanceof SigningError ? error.code : 'OPERATION_FAILED',
            message: error instanceof SigningError ? error.message : 'The document operation failed. No document contents are logged.'
        } };
    }
    process.send(reply, error => {
        if (process.connected) process.disconnect();
        if (error) process.exitCode = 1;
    });
});
