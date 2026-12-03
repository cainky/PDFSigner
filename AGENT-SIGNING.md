# Local agent signing

Latest release checks and remaining launch requirements: [RELEASE-CHECKS.md](RELEASE-CHECKS.md).

Security review update: local agent inspection, preparation and finalization now reject detected PDF JavaScript, executable actions, remote file actions, file specifications and embedded files. The check traverses direct and indirect dictionaries, arrays and stream dictionaries without recursion, handles reference cycles, and applies a structural inspection budget. Ordinary web hyperlinks remain supported. Some legitimate documents with scripts, attachments or external file references are intentionally unsupported; use a checked static copy. This is a conservative structure check, not malware detection or a guarantee that every viewer-specific behavior is removed. CLI and MCP operations now use short-lived child processes with a 30-second deadline and a 256 MiB V8 old-generation heap limit. This is not an OS sandbox or total-memory cap. Current agent regression count: 35.

The child receives requests over IPC rather than command-line document paths. Its environment contains only basic OS, temporary-directory, locale and home-directory values; application credentials and Node launch options are not forwarded. Parser stdout/stderr are discarded, known failures return sanitized JSON, and replies are limited to 2 MiB. The parent terminates a worker on timeout and on normal exit; the CLI also handles SIGINT/SIGTERM. Abrupt OS termination is not a Windows Job Object guarantee. A timeout or crash can leave new partial artifacts, so inspect them and retry with fresh paths; existing files are never deliberately replaced. Direct imports from `agent/signing.cjs` remain in-process for trusted fixtures; use the CLI/MCP boundary for the child-process controls. Neither the child nor its parent has an OS-enforced filesystem/network sandbox. The V8 heap flag excludes native allocations and buffers, so public or multi-tenant use still requires stronger process containment and total-resource enforcement.

Implementation target: inspect local PDFs, prepare an exact visual-signature preview, and finalize those exact bytes after explicit user authorization or an applicable standing authorization. No mail sending, hosted service, telemetry, certificate signing, automatic approval or document execution.

The digest is an integrity check, not identity verification. A process that controls the agent and local files can supply an approval digest itself. MCP signing tools are disabled by default; enabling them requires the host's explicit `mcp --allow-signing` launch configuration. The MCP host must still enforce authorization and show the preview before allowing finalization. Do not describe this as independently verified human consent.

| ID | Requirement | Check | Result |
| --- | --- | --- | --- |
| A1 | Inspect without modifying the source | Page geometry and named field bounds, source hash unchanged | Pass on synthetic fixtures |
| A2 | Prepare a reviewable visual signature | Original content/fields preserved, preview PDF and manifest produced in a fresh bundle | Pass on synthetic fixtures and rendered check |
| A3 | Bind approval to exact bytes | Wrong approval, changed source, changed manifest or changed preview fails | Pass |
| A4 | Prevent unsafe placement and replacement | Reject unsupported documents, out-of-bounds placements, existing output and source replacement | Pass on tested cases |
| A5 | CLI and MCP work as local process interfaces | Real subprocess inspect/prepare/finalize plus MCP initialization and tools | Pass |

No agent interface existed at the start of this work. Existing browser export and mailer changes remain protected. Runtime uses the installed pdf-lib; preparation preserves the source's vector pages and interactive AcroForm fields rather than using the browser's raster export. Initial placement supports unrotated pages, using PDF points with a bottom-left origin. All approval and signing examples/tests use synthetic identities and documents.

## Run locally

Requires Node 20 or later and `npm install`. The browser page still needs no local runtime; this separate CLI uses pdf-lib as a production dependency. No global installation, HTTP listener or account is required.

```powershell
node bin/pdfsigner-agent.cjs inspect --input "C:/private-signing/form.pdf"
node bin/pdfsigner-agent.cjs prepare --request "C:/private-signing/request.json"
```

Example `request.json`, with paths replaced by your own private local paths:

```json
{
  "input_path": "C:/private-signing/form.pdf",
  "bundle_path": "C:/private-signing/review-001",
  "signature": { "type": "text", "text": "Your authorized name" },
  "placements": [{ "page": 1, "x": 100, "y": 100, "width": 200, "height": 30 }]
}
```

`bundle_path` must not exist; its parent must exist. The bundle contains `preview.pdf` with the visual mark already applied and `manifest.json` with source/preview hashes and the placement plan. Preparation does not transmit either file. Show both to the user. The prepared preview is already a signed-looking PDF, so the host must also prevent unauthorized delivery or use of that preview. Finalization is an integrity workflow, not a way to make local files inaccessible to an agent that already has filesystem access.

After actual user approval of the exact preview and manifest, use the returned `approval_digest`:

```powershell
node bin/pdfsigner-agent.cjs finalize --bundle "C:/private-signing/review-001" --approved-digest "<approved 64-character digest>" --output "C:/private-signing/signed.pdf" --authorization-mode per_document --authorization-reference "<reference to the actual user authorization>"
```

An applicable, narrowly defined standing authorization can use `standing_authorization` instead. The server records the caller's assertion in the JSON result and reports `authorization_verified_by_server: false`; it does not authenticate a signer, independently verify consent, persist a trusted audit log, or manage revocation of standing authorization. Host policy is responsible for those decisions. The output hash can be recorded by the host alongside its own approval record.

Finalization checks the current source and preview against the approved manifest. It copies the exact reviewed bytes, without rerendering or resigning. A retry to an output with identical bytes is idempotent; a different existing file is protected. Files are created exclusively. An I/O failure can leave a partial newly created file or review bundle; the source and prepared preview remain available, and a fresh output/bundle path is needed to retry. Never treat a failed response as a successful finalization.

For a user-provided signature PNG, use `"signature": { "type": "png", "path": "C:/private-signing/signature.png" }`. The image is aspect fitted and centered in each box. Typed signatures use Helvetica Oblique, with printable ASCII text only; a PNG can carry another script or a handwritten mark. The same explicitly authorized signature can be applied at 1 to 50 explicit placements. No automatic name inference, signature extraction, form filling, OCR or signature-field discovery is promised. Inspection returns existing field names/types/widget rectangles to assist placement, without returning existing field values.

## MCP

Start `node bin/pdfsigner-agent.cjs mcp`. By default the server exposes only `inspect_document`; it rejects direct calls to either signing tool before touching files. Initialization capabilities and tool arguments cannot enable signing. A typical MCP client entry is:

```json
{
  "mcpServers": {
    "pdfsigner-local": {
      "command": "node",
      "args": ["C:/Users/kylec/Documents/PDFSigner/bin/pdfsigner-agent.cjs", "mcp"]
    }
  }
}
```

This is a configuration example; no host settings were modified. A host with actual authorization controls may add `--allow-signing` after `mcp` in its launch arguments to expose `prepare_signature` and `finalize_signature`. Preparation already creates a signed-looking preview, so both tools require this opt-in. The switch enables capability; it does not approve a document or authenticate consent. The host must control launch configuration, obtain authorization for using a signature, and enforce approval of the exact preview before finalization. A process with shell access as the same user can run the separate CLI or change its own launch configuration; this gate is not a sandbox for that process. Tool annotations and a digest are not authorization controls. The server follows MCP's [stdio framing](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), [initialization lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) and [tool-call messages](https://modelcontextprotocol.io/specification/2025-11-25/server/tools). It supports protocol versions 2025-11-25 and 2024-11-05 and negotiates 2025-11-25 for unknown versions, allowing an incompatible client to disconnect. It does not implement HTTP, streaming progress, cancellation, prompts, resources, elicitation or independent human-consent verification.

Tool calls are serialized; input lines are bounded to 64K characters. Only protocol JSON is written to stdout. The CLI also returns JSON and uses a nonzero exit code on failure. Raw PDF/library diagnostics and request payloads are not logged. Deliberate tool results can contain local paths, field names, hashes and an authorization reference; the host can retain these and the request arguments under its own logging policy. Prepared PDFs and signature assets contain private information. Keep them in private local storage, outside public site folders and source repositories. POSIX modes are requested for new files; Windows protection depends on the directory's actual ACLs. This local process has its launch user's filesystem permissions and is not a sandbox for malicious PDFs.

## Limits and mailing boundary

Maximum input/prepared output is 25 MB and 100 pages. Signature PNGs are limited to 1 MB, 4096 pixels per side and 4 megapixels. Request JSON is bounded to 64 KB. This version rejects XFA, encrypted/unreadable documents, certificate-signature fields (including empty ones), certified-document permissions, rotated placement pages, nonstandard UserUnit and invalid visible page geometry. Placement uses the intersection of CropBox and MediaBox. It preserves existing form appearances; it does not repair stale or malformed appearance streams. Synthetic tests are not universal PDF compatibility evidence.

This adds visual marks only. No certificate, trusted timestamp, identity verification, legal-validity claim or original digital-signature preservation is provided. No user documents were signed during implementation. No hosted API or installable published package was released.

The returned `output_path` and `output_sha256` are the handoff for a separate mailing workflow. The existing mailer MCP can prepare a human checkout, but this tool never calls it or sends a file. Signature authorization does not authorize mailing, a recipient, payment or outreach. Those actions require their own applicable authorization and the mailer's document/price/destination review.

## Verification

`npm run test:agent` covers the core operations plus real CLI/MCP subprocesses. It checks tamper rejection, logical form-value preservation, protected source/output paths, explicit authorization fields, geometry/size bounds, PNG handling, protocol ordering, malformed and oversized messages, and exact-byte retries. `npm test` now includes these tests before the existing browser suite, so CI exercises the new interface too.

With the existing local server on port 8765, `node agent/verify-preview.cjs` creates a synthetic source and approved output, renders both, checks that pixels outside the signature box are unchanged, checks for added signature ink, and verifies that original and signature text remain searchable. The initial rendered check passed with zero difference outside the signature area; source and preview PNGs were visually inspected. Evidence is in `C:/Users/kylec/AppData/Local/Temp/pdfsigner-agent-visual-jab5sB/`. Rendering uses the existing pinned PDF.js; independent Poppler, other browser engines and real-world form coverage remain unverified.

Validation in this checkout: 28 agent tests and 31 existing browser checks pass; `npm test` runs both suites. The agent tests include current/legacy MCP negotiation and unknown-version fallback. The local render check passed and its source/preview PNGs were inspected, including the final check under `C:/Users/kylec/AppData/Local/Temp/pdfsigner-agent-visual-iVsYDV/`. Syntax and whitespace checks passed. The Node test script lists files explicitly to avoid depending on shell wildcard expansion on Windows. No new frontend was built; no host configuration, websystems implementation, global installation, deployment, real user signing, mailing or payment was performed.

## Filesystem and protocol self-review

| ID | Requirement | Check | Result |
| --- | --- | --- | --- |
| H1 | Explicitly non-local/device/stream paths are outside the local-file interface | Reject URI, UNC, device, drive-relative, reserved device and NTFS stream paths before opening or writing | Pass on tested Windows paths |
| H2 | Ordinary local paths still work | Existing CLI/MCP and approval tests remain passing | Pass |
| H3 | A finalized output is not an alias to a review artifact | Reject pre-existing hard links to source/review files | Pass |
| H4 | Partial writes cannot be reported as successful signing | Fault injection leaves source/review intact, returns an error and supports recovery to a fresh output | Pass |

Before this review, a Windows output path naming an NTFS alternate data stream was accepted. The synthetic regression demonstrated a signed copy attached to a test source file as a stream, not a normal standalone output. Explicit URI/UNC/device paths also reached the file-opening API. These forms now fail path validation before filesystem access, along with ambiguous drive-relative paths, reserved Windows device names and trailing spaces/periods. The path logic follows Microsoft's [file naming rules](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file) and [stream naming semantics](https://learn.microsoft.com/en-us/windows/win32/fileio/file-streams). The share/device test stubs opening entirely; no remote share or actual device was contacted.

A second regression reproduced acceptance of an existing hard link to `preview.pdf` as an idempotent finalized output. That was not an independent copy: editing the review file would change the linked output. Existing outputs are now checked by filesystem device/inode identity against source, preview and manifest before being accepted as a retry. Symlinks and non-regular existing outputs are rejected. Ordinary independent files with the exact approved bytes remain valid retries.

Disk-full injection confirms output-write and manifest-write failures return errors rather than successful signing. The original document and prepared preview are retained. A partial new output is not accepted as an exact-byte retry; a fresh output path recovers successfully. This intentionally does not claim atomic publication or eliminate partial files after an I/O failure. The host must wait for a successful response and its output hash before using the result. Protocol tests also verify that signing requests before initialization, or with unsupported properties, create no review bundle.

This is lexical path validation and alias protection, not a filesystem sandbox. Mapped drives, mounted filesystems, junctions or other indirection can still reference remote storage. Arbitrary concurrent filesystem changes by another process with the same user permissions are outside this guarantee. The host must enforce allowed locations and actual authorization; these changes do not authenticate a human or prevent a privileged agent from bypassing the workflow.

Validation for this pass: the canonical `npm test` passed 18 agent tests and 31 browser checks. The new Windows stream and hard-link regressions failed before their fixes and pass afterward. Partial-write and incomplete-bundle fault tests pass. CLI/MCP subprocess tests, syntax checks and `git diff --check` pass. Rendering code did not change, so the previously inspected synthetic render evidence was reused. No user documents, host settings, external shares/devices, real signatures, mailing, payment or deployment were involved. The local test server was stopped afterward.

## Bundle-validation review

| ID | Requirement | Check | Result |
| --- | --- | --- | --- |
| B1 | A matching hash cannot bypass manifest schema validation | Reapproved malformed manifests fail without output | Pass |
| B2 | Finalization still enforces PDF format and document bounds | Hash-matching non-PDF, XFA source and changed page geometry are rejected | Pass |

The baseline accepted a manifest with missing placement data when its digest was supplied, and accepted non-PDF preview bytes when the preview hash and manifest approval digest were recomputed. Those failures were reproduced using synthetic bundles. The fix validates the complete version-1 manifest, including signature kind and hash, canonical creation timestamp, absolute local source path, placement list and rejection of unknown properties. Finalization then parses both source and preview through the same PDF restrictions as preparation, verifies that page count/boxes/rotation/UserUnit match, and checks placements against the source again before creating output. Page validation also rejects invalid visible geometry on unselected pages.

Additional regressions cover unsupported signature metadata, malformed timestamps, out-of-bounds placement plans, an added preview page and an XFA source even when every supplied hash matches. A hash is still an integrity check only: this is format validation, not proof that the tool originally created the bundle or that a human approved it. A privileged local agent can construct another internally valid bundle. The host's authorization and document review remain the trust boundary.

Validation for this pass: `npm test` passed 20 agent tests and 31 browser checks. The agent suite was rerun after adding explicit coverage for invalid geometry on an unselected page and still passed all 20 tests. The matching-hash malformed-manifest and non-PDF-preview regressions failed before their fixes and pass afterward. Syntax and whitespace checks passed. Rendering and browser implementation did not change; their existing visual evidence was reused. No user documents, settings, mailing, payment or deployment were involved. The local test server was stopped afterward.

## Signature ink bounds and concurrent finalization

| ID | Requirement | Check | Result |
| --- | --- | --- | --- |
| P1 | Visible typed marks stay inside their approved rectangles | Render descenders, italic overhang and page-edge cases at 4x; zero dark pixels outside each rectangle | Pass on five rendered fixtures |
| P2 | Moving a signature box to the page edge does not clip its mark | Same glyph has identical rendered ink count at interior and page-edge positions | Pass |
| P3 | Concurrent retries preserve exact output | At least one call succeeds, no different bytes are published, later exact retry succeeds | Pass in module and real CLI-process tests |

The baseline rendered italic overhang and descenders outside their boxes; moving the same mark to a page edge clipped part of it. Advance widths and an approximate baseline were not sufficient to bound visible ink. Typed preparation now computes pen positions including kerning, uses the selected standard font's complete AFM bounding box, fits those conservative bounds with one point of padding, and rejects text below the existing six-point readability floor. This can make a short mark smaller than the old layout. The source of the font bounds is the installed implementation's standard-font data; because this involves library internals, missing or malformed font metrics fail closed instead of reverting to approximate bounds. A dependency update must rerun the rendered regression.

`agent/verify-placement.cjs` tests five synthetic cases at 4x, including descenders, narrow italic marks and placement at the bottom edge. It requires zero dark pixels outside each box and identical ink counts for the interior/edge pair. It is now part of `npm test` so the regression is not only a manual check. Evidence from the first passing run is under `C:/Users/kylec/AppData/Local/Temp/pdfsigner-placement-0CKRmy/`. This uses the application's PDF.js renderer and the fixed Helvetica Oblique font; it is not cross-renderer or arbitrary-font evidence.

The concurrent tests cover eight in-process requests and two actual CLI processes targeting the same output. A held partial write is also tested: a retry must fail while the output is incomplete, and must succeed as an exact-byte retry after the first write completes. No new claim of atomic publication is made; consumers must still wait for a successful result. Existing approved previews are not rerendered or silently changed by the new layout.

Validation for this pass: the canonical `npm test` passed 22 agent tests, 31 browser checks and all five rendered placement fixtures. The additional full-preview render check passed with unchanged pixels outside the signature area and searchable original/signature text; its PNG was visually inspected under `C:/Users/kylec/AppData/Local/Temp/pdfsigner-agent-visual-wGcDVr/`. The final placement run is under `C:/Users/kylec/AppData/Local/Temp/pdfsigner-placement-ToA3Li/`. Syntax and whitespace checks passed. No user document, host configuration, mailing, payment or deployment was involved. The local test server was stopped afterward.

## Image-signature and request-budget review

| ID | Requirement | Check | Result |
| --- | --- | --- | --- |
| I1 | A signature image has visible ink on white paper | Blank and effectively transparent PNGs fail before a review bundle is created | Pass |
| I2 | Metadata cannot bypass the static image budget | Animation controls, duplicate image headers and excessive decompression fail before decoding | Pass on synthetic metadata/payload cases |
| I3 | A burst of MCP messages has a bounded retained queue | A held request triggers input backpressure and resumes safely after completion | Pass |

Baseline regressions showed that opaque white and invisible PNGs could be prepared as signatures; animation and duplicate image-header chunks reached the decoder despite the intended image budget; and a held MCP call allowed an arbitrarily long promise/request queue to build. All were reproduced without customer data or large hostile allocations. The previously accepted white pixel fixture was replaced by an explicitly visible black fixture, while negative tests now cover white, zero-alpha and effectively transparent marks.

Preparation checks static PNG chunk boundaries, a single valid IHDR, supported color/depth/compression/filter/interlace metadata and a final IEND before decoding. Text-metadata keyword/language/translated-key terminators must lie inside their own chunks; this prevents the installed decoder's unbounded terminator searches from escaping malformed chunks. The pre-decoder regression uses a stub and does not execute the potentially hanging decoder path. Animation controls are rejected before frame expansion. The concatenated IDAT zlib stream is preflighted against the exact scanline byte count for its dimensions, color type, bit depth and interlace passes. Incomplete data, invalid filter bytes and excessive expansion are rejected. Valid 16-bit RGBA and a hand-built 3x3 Adam7 fixture remain supported. The pass layout follows the W3C [PNG interlace specification](https://www.w3.org/TR/png/#8InterlaceMethods). Invalid or excessive expansion is rejected before the image decoder. The cap uses Node's documented [maxOutputLength option](https://github.com/nodejs/node/blob/v20.19.0/doc/api/zlib.md). This is not a complete PNG security audit or a CRC validator, and it does not make the PDF parser a sandbox.

After decoding, the image must contain at least one pixel whose alpha-composited luminance differs from white by 16 or more on the 0 to 255 scale. White-on-dark-only artwork and extremely faint marks are unsupported by this paper-oriented workflow. This only checks for visible ink, not whether the mark is a name, autograph, valid authorization or genuine identity. Decoded pixel access uses the installed library's image representation; if those pixels are unavailable after a dependency change, preparation fails closed. Existing approved PDFs are still finalized byte for byte and are not silently reinterpreted.

MCP input is now pulled one request at a time rather than eagerly feeding an unbounded promise queue. Stream backpressure applies while a call is held or a response is waiting to drain. A further regression reproduced a hang when the response stream closed before drain; drain/error/close handlers now settle that wait and clean up their listeners. Line limits and protocol ordering remain enforced. There is still no per-tool cancellation or hostile-PDF process sandbox; a host that needs those controls must enforce them separately.

Validation for this pass: `npm test` passed 28 agent tests, 31 browser checks and five rendered placement fixtures. New negative tests failed before their fixes and now pass for blank PNG admission, metadata reaching the decoder, missing text terminators, queue backpressure and closed-response shutdown. The metadata/decompression cases use decoder stubs or small synthetic payloads; no large hostile allocation or hanging decoder was executed. Positive static PNG tests include 16-bit and 3x3 Adam7 samples. Syntax and whitespace checks passed. No user document, host configuration, mailing, payment or deployment was involved. The local test server was stopped afterward.
