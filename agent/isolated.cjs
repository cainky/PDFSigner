'use strict';
const childProcess = require('node:child_process');
const path = require('node:path');
const { SigningError } = require('./signing.cjs');
const METHODS = new Set(['inspectDocument', 'prepareSignature', 'finalizeSignature']);
const workers = new Set();
const stopWorkers = () => { for (const worker of workers) worker.kill(); };
process.once('exit', stopWorkers);

// Options are host-side only. No tool argument controls the worker or limits.
function runIsolated(method, args, { timeoutMs = 30000, workerFile = path.join(__dirname, 'operation-worker.cjs') } = {}) {
    if (!METHODS.has(method)) return Promise.reject(new SigningError('INVALID_ARGUMENTS', 'Unsupported local operation.'));
    return new Promise((resolve, reject) => {
        let reply, settled = false, worker, timer;
        const failure = (code, message) => {
            if (settled) return;
            settled = true;
            if (worker) worker.kill();
            reject(new SigningError(code, message));
        };
        try {
            const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|WINDIR|TEMP|TMP|USERPROFILE|HOME|LANG|LC_ALL|TZ)$/i.test(key)));
            worker = childProcess.fork(workerFile, [], {
                execArgv: ['--max-old-space-size=256', '--max-semi-space-size=16'],
                env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
            });
            workers.add(worker);
            worker.once('close', code => {
                clearTimeout(timer);
                workers.delete(worker);
                if (settled) return;
                if (code !== 0 || !reply || typeof reply.ok !== 'boolean') {
                    failure('OPERATION_FAILED', 'The document worker stopped unexpectedly. No document diagnostics are logged.');
                } else {
                    settled = true;
                    if (reply.ok) resolve(reply.value);
                    else reject(new SigningError(reply.error.code, reply.error.message));
                }
            });
            worker.once('error', () => failure('OPERATION_FAILED', 'Could not run the document worker.'));
            worker.on('message', message => {
                if (reply || !message || typeof message.ok !== 'boolean' ||
                    (!message.ok && (typeof message.error?.code !== 'string' || typeof message.error?.message !== 'string')) ||
                    Buffer.byteLength(JSON.stringify(message)) > 2 * 1024 * 1024) {
                    return failure('OPERATION_FAILED', 'The document worker returned an invalid response.');
                }
                reply = message;
            });
            timer = setTimeout(() => failure('OPERATION_TIMEOUT', 'The document operation exceeded its time budget and was stopped. New files may be incomplete; inspect them and retry with fresh paths.'), timeoutMs);
            worker.send({ method, args }, error => {
                if (error) failure('OPERATION_FAILED', 'Could not deliver the local document request.');
            });
        } catch {
            clearTimeout(timer);
            failure('OPERATION_FAILED', 'Could not start the document worker.');
        }
    });
}
module.exports = { runIsolated, stopWorkers };
