#!/usr/bin/env node
'use strict';
const { SigningError, readLocalFile } = require('../agent/signing.cjs');
const { runIsolated, stopWorkers } = require('../agent/isolated.cjs');
process.once('SIGINT', () => { stopWorkers(); process.exit(130); });
process.once('SIGTERM', () => { stopWorkers(); process.exit(143); });
const inspectDocument = args => runIsolated('inspectDocument', args);
const prepareSignature = args => runIsolated('prepareSignature', args);
const finalizeSignature = args => runIsolated('finalizeSignature', args);
const { startMcp } = require('../agent/mcp.cjs');

// Dependency warnings must not corrupt MCP/CLI stdout or reveal PDF contents.
console.log = console.warn = console.error = () => {};
const write = value => process.stdout.write(JSON.stringify(value) + '\n');
async function main() {
    const [command, ...rest] = process.argv.slice(2);
    if (command === 'mcp' && (!rest.length || (rest.length === 1 && rest[0] === '--allow-signing'))) {
        startMcp(process.stdin, process.stdout, { allowSigning: rest[0] === '--allow-signing' }); return;
    }
    if (command === 'help' || command === '--help' || !command) {
        write({ commands: {
            inspect: 'inspect --input <local.pdf>',
            prepare: 'prepare --request <request.json>',
            finalize: 'finalize --bundle <dir> --approved-digest <sha256> --output <signed.pdf> --authorization-mode <per_document|standing_authorization> --authorization-reference <reference>',
            mcp: 'mcp [--allow-signing] (stdio; inspection only by default; host opt-in enables prepare/finalize)'
        }, signature_type: 'visual_only', approval: 'The host must enforce actual user authorization; hashes do not verify human consent.' }); return;
    }
    const flags = {};
    for (let i = 0; i < rest.length; i += 2) {
        const name = rest[i];
        if (!/^--[a-z-]+$/.test(name) || !rest[i+1] || rest[i+1].startsWith('--') || Object.hasOwn(flags, name)) throw new SigningError('INVALID_ARGUMENTS', 'Flags must be unique name/value pairs.');
        flags[name] = rest[i+1];
    }
    const expected = {
        inspect: ['--input'], prepare: ['--request'],
        finalize: ['--bundle', '--approved-digest', '--output', '--authorization-mode', '--authorization-reference']
    }[command];
    if (!expected || expected.length !== Object.keys(flags).length || expected.some(flag => !Object.hasOwn(flags, flag))) throw new SigningError('INVALID_ARGUMENTS', 'Unknown command, missing flags or unsupported flags. Run help.');
    if (command === 'inspect') write(await inspectDocument({ input_path: flags['--input'] }));
    else if (command === 'prepare') {
        const bytes = await readLocalFile(flags['--request'], 65536);
        let request;
        try { request = JSON.parse(bytes.toString('utf8')); }
        catch { throw new SigningError('INVALID_ARGUMENTS', 'Could not parse request JSON.'); }
        write(await prepareSignature(request));
    } else write(await finalizeSignature({ bundle_path: flags['--bundle'], approved_digest: flags['--approved-digest'], output_path: flags['--output'], authorization_mode: flags['--authorization-mode'], authorization_reference: flags['--authorization-reference'] }));
}
main().catch(cause => {
    write({ error: cause instanceof SigningError ? cause.code : 'OPERATION_FAILED', message: cause instanceof SigningError ? cause.message : 'The local operation failed. No document contents are logged.' });
    process.exitCode = 1;
});
