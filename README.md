# PDF Signer ✍️

A dead-simple, browser-based PDF signing tool.

**[Click here to try it now](https://cainky.github.io/PDFSigner/)** (no download required)

## About Visual Signatures

This tool adds a **visual signature** to your PDF: your name rendered in a handwriting-style font, placed where you want it.

Check the recipient's requirements before signing. This tool adds a visible mark; it does not verify identity, provide a certificate signature or maintain a trusted signing audit trail. Whether that mark is accepted depends on the document, recipient and applicable rules.

- No installs.
- The PDF libraries and worker are bundled locally. Keep `vendor/` with the app when serving it; signature fonts use Google Fonts.

## Features

For local agents, a separate [CLI and stdio MCP interface](AGENT-SIGNING.md) can inspect PDFs, prepare a visual-signature preview and finalize exact approved bytes. Start with `node bin/pdfsigner-agent.cjs help`. It preserves the input, rejects changed review bundles and never sends mail. The host must enforce actual authorization; a hash is an integrity check, not proof of human approval.

- Load any PDF.
- Type your signature (customizable fonts coming soon!).
- Place your signature wherever you want.
- Save the signed PDF.

## How to Use

### Option 1: Use Online (easiest)
Just visit **[cainky.github.io/PDFSigner](https://cainky.github.io/PDFSigner/)** (works in any modern browser).

### Option 2: Run Locally
1. Download `index.html`
2. Open it in your browser
3. Upload a PDF, type your signature, place it, and save!

Signing happens locally in your browser. After saving a PDF with a placed signature, you can choose **Mail this by Registered Mail**. That action shares the signed PDF with [Websystems mailer](https://mailer.websystems.co/) for a price check and checkout. Nothing is mailed or charged until you review the recipient, price and terms and pay. Keep your downloaded copy.

Export creates a static rasterized copy. XFA-only forms are rejected because their form content is not rendered by this tool's canvas export. Print such a form to PDF in your PDF viewer, check the resulting fields and pages, then upload that copy. A rejected replacement leaves the previous document and signed download available. Synthetic filled AcroForm text/checkbox fixtures pass upright and 90-degree rotation checks; this does not establish support for every form format. Run `node pdf-fidelity.test.js` with the existing local port 8765 server for those regression checks.

The handoff accepts up to five pages and 4 MB. Mailer also checks page size (A4 or smaller, with tolerance for US Letter), PDF validity and current limits before payment. If the new tab is blocked or transfer fails, download the signed PDF again and upload it manually. Signing and download remain usable when mailer or measurement is unavailable.

Measurement sends only `signature_completed` and `mail_clicked`, without document content, filenames, signature text, addresses, cookies or visitor IDs. The server stores daily UTC totals. Do Not Track and Global Privacy Control disable these requests. Counts measure successful signed exports and button attempts, not unique people, payments or delivered letters. Repeat exports/clicks can count again; blocked requests can undercount.

Integration details, rollout order and aggregate-count query are in [the handoff notes](MAILER-HANDOFF.md). Run `node mail-handoff.test.js` with the sibling websystems checkout installed to test the browser protocol. Set `MAILER_REPO` for a different checkout path and `MAILER_BASE=http://localhost:3000` to include the real mailer form with mocked quote/payment responses.

With a local mailer running, `node mailer-checkout.test.js` checks manual-file precedence, malformed responses, quote ordering and same-file retry. Setting `MAILER_BASE=http://localhost:3000` for `npm test` additionally verifies that the actual signed export is accepted by the real local quote API; that API needs a local database. It creates no order or payment.
