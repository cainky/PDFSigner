# Release checks, 2026-12-03

Release validation record: the user authorized push and deployment after these local checks. Publication uses isolated checkouts to preserve unrelated pending work. Deployment receipts and live smoke-test results are reported separately; older chronological notes describe earlier checks and limitations.

## Changes in this pass

- MCP defaults to inspection only. Both preparation and finalization require the host-controlled `mcp --allow-signing` launch switch. Forged initialization capabilities, tool arguments and authorization references cannot enable the disabled tools. Preparation is gated because its preview already contains the signature.
- This is a capability gate, not independent human approval. An enabled host must enforce actual authorization, preview review and any standing policy. A process with the same user's shell access can invoke the CLI directly. No host configuration was changed.
- Mobile Place and Cancel buttons previously inherited full width and overlapped. A real pointer click intended for Place hit Cancel. They now have separate targets at least 44 pixels high. The regression checks actual pointer placement and keyboard confirmation.
- Long signatures previously overflowed their placement rectangle and could be clipped by the page. Text now fits the rectangle's width and height, and export uses that fitted font size. A long name in a small box can be small; enlarge the placement before confirming if needed. This does not establish support for every script or font.
- Transfer failures now refer to the actual download control instead of incorrectly pointing below the message.
- README no longer makes broad document-validity or commercial e-signature equivalence claims.

## Observed checks

| Check | Result | Scope |
| --- | --- | --- |
| `npm test` | Pass | 35 agent tests, 31 browser checks, five agent placement renders and seven responsive widths from 320 to 1440 pixels with empty, signed, popup-blocked and dark states |
| Real signing app to real Next checkout | Pass in Chromium and Firefox | Actual upload, placement, export, popup and origin-checked transfer; exact exported bytes reach checkout; Registered selected; consent unchecked; original signed download retained |
| Quote/payment boundary | Local fixture only | Quote response mocked at $29; order creation blocked; no live uploads, counters, payments or mail |
| Independent agent PDF rendering | Pass with MuPDF | Filled field and searchable content retained; original pixels outside the signature area unchanged; 3,078 new signature ink pixels |
| Independent browser-export rendering | Pass for one filled-form fixture | MuPDF comparison of original content region: 2.21% Chromium and 2.02% Firefox of original dark pixels become light, under the fixture's 5% threshold; different rendering and raster compression prevent pixel identity |
| Checkout failure regression suite | Six checks pass | Manual-file precedence, malformed responses, same-file retry, quote ordering, recovery and submission locking |
| Browser handoff suite | Pass | Exact bytes, forged messages, acknowledgement, retained download, popup failure, limits and privacy opt-out |
| Local rendered review | Pass for affected controls | 360, 390, 768 and 1280 pixels; no page overflow in empty, signed and popup-blocked states; placement controls do not overlap; screenshots inspected |

The handoff fixture now serves the actual workspace stylesheet and hides the unused canvas as the omitted app initializer does in the empty state. Its prior overflow came from displaying that canvas beside the empty-state paper. Both the initialized app and the corrected fixture have zero horizontal overflow at all four widths. No overflow-hiding CSS was added.

The current UI review used the local clear-product-design skill under the updated project instructions. Earlier hosted Better Design calls failed with quota exhaustion; no hosted review is claimed. The weakest remaining visual tradeoff is legibility of a very long signature inside a small placement box; the full name now remains inside that box rather than being silently clipped.

## Reproduce

Start the signer with `npm run serve`. Run the existing websystems production build on a free local port, for example `pnpm exec next start -p 3013`, without stopping other local services. Then:

```powershell
npm test
$env:MAILER_BASE='http://localhost:3013'
uv run --no-project --with playwright --with pymupdf python agent/verify-release.py
node mailer-checkout.test.js
node mail-handoff.test.js
```

The release check uses installed Playwright browser executables from this Windows user's browser cache. It intercepts both production browser origins and serves their responses from localhost, preserving the real postMessage origin checks without altering product source. It is local integration evidence, not a production test. Synthetic documents use a fresh temporary directory and are removed afterward. Layout PNGs remain in the reported temporary evidence directory. `npm test` includes the mobile placement regression in CI.

## Still required for launch

1. Review and release only the scoped PDFSigner and mailer files. Both repositories contain other pending work; none was staged, restored, committed or deployed in this pass. Websystems implementation was unchanged in this pass; its previously passing build/layout gates were not repeated.
2. Deploy websystems first, then PDFSigner, following [the handoff rollout notes](MAILER-HANDOFF.md). Verify the live popup handoff, current quote and cancellation before payment. Local origin interception does not verify production hosting headers, deployed assets or routing.
3. Any payment or physical fulfilment test needs its own authorized scope. No real checkout, charge, delivery, legal-service suitability or receipt has been established here. Fulfilment remains the existing mailer workflow.
4. Host authorization policy must be configured before enabling agent signing. The switch alone is not approval, identity verification, a trusted audit trail or revocation management.
5. General PDF compatibility remains bounded. The browser export rasterizes content; the agent rejects XFA, encrypted PDFs and certificate-signature fields. Synthetic form/engine checks do not prove fidelity for every PDF, font, document template or assistive workflow.

No user documents, outreach, real orders, payments or mailings were used. No document contents were added to telemetry.

## Subsequent focused security review

The agent path preserved original PDF objects, including active content. A synthetic document with JavaScript passed inspection before the fix. The shared loader now rejects known script and executable-action structures, attachments and external file specifications before creating a signed review artifact. The same check applies to both source and preview during finalization, including a preview whose manifest and approval hashes were recomputed by its caller. Traversal covers nested direct objects, indirect references and stream dictionaries with cycle handling and a 100,000-object inspection budget. Regression tests first reproduced the missing rejection, then passed for document scripts, page actions, launch actions and attachments. A positive cyclic-reference/hyperlink fixture also passes. No embedded script or executable was executed.

`npm audit --omit=dev --json` reported zero production npm advisories for this installed dependency tree. This excludes CDN resources. The browser still uses PDF.js 3.11.174 with `isEvalSupported: false`, which is the workaround documented in [Mozilla's CVE-2024-4367 advisory](https://github.com/mozilla/pdf.js/security/advisories/GHSA-wgrm-67xf-hhpq). It is an older dependency with an explicit mitigation, not an upgraded or comprehensively audited renderer. CDN scripts and worker loading remain supply-chain trust boundaries.

The handoff checks exact origin, opener source and nonce, transfers bytes only after the explicit button action, and retains the signed download on failure. The receiver still requires user review and checkout consent. Aggregate measurement is intentionally unauthenticated: an HTTP caller can forge Origin and inflate totals, so counts must not be treated as trusted payment, fulfilment or authorization records. No new identifier collection was introduced to address that tradeoff.

At this point in the review, parser isolation and runtime CDN code loading were still open. The subsequent pass below addresses those two areas within explicit limits. Host approval is still required when agent signing is enabled; local paths are not a filesystem sandbox; structural rejection is not a malware scan or full sanitization. Do not expose this local interface as a public or multi-tenant signing service on the strength of these tests. No new mailer vulnerability was confirmed in this focused pass, and websystems source was left unchanged.

## Parser containment and browser dependency loading

CLI and MCP inspection, preparation and finalization now run in short-lived child processes. The parent applies a 30-second wall-clock deadline and launches each child with a 256 MiB V8 old-generation heap limit and 16 MiB semi-space setting. These flags constrain V8 heap regions, not total RSS, native allocations or buffers; see the [Node CLI documentation](https://nodejs.org/docs/latest-v20.x/api/cli.html#--max-old-space-sizesize-in-mib). This improves recovery from parser hangs and crashes but is not a full security sandbox or hard total-memory cap.

Document paths and requests travel over IPC. Worker stdout and stderr are discarded; application credentials and inherited Node launch options are excluded from the child environment. Structured replies have a 2 MiB budget. Worker crashes and malformed replies fail closed. A real synthetic synchronous loop was terminated with a short test deadline, its process exit was observed, and a subsequent ordinary inspection succeeded. The standard CLI/MCP round-trip tests still pass through the new process boundary. No large memory-exhaustion payload was executed; tests verify the configured heap flags rather than claiming a total-memory limit. Direct core imports remain in-process. Normal exit and CLI SIGINT/SIGTERM terminate registered workers; abrupt OS kills are not guaranteed to clean up descendants without OS job/container controls. A killed write can leave a partial new artifact and must not be treated as success.

The browser now loads its pinned PDF.js, PDF.js worker and pdf-lib assets from `vendor/`, rather than executing PDF libraries from a CDN at runtime. The vendoring utility downloaded exact-version npm archives, checked their pinned SHA-512 archive integrity before reading selected members, retained upstream licenses and recorded per-file SHA-256 hashes. It does not run installation scripts, extract arbitrary archive paths or replace differing existing files. `python scripts/vendor-libraries.py --check` verifies the five local files offline. The browser suite blocks external script requests and completes real signing/export using local assets. Google Fonts remains an external font/style dependency. PDF.js is still 3.11.174 with the documented eval mitigation; vendoring does not upgrade it or erase its age-related risk.

Deploy the entire `vendor/` tree and its licenses with `index.html`, `ui.css` and `mail-handoff.js`. Remaining priorities are an upgraded renderer, OS-enforced process/filesystem/network containment and total-memory limits where hostile or multi-tenant workloads require them, and actual host approval policy. No host settings, mailer implementation, payment, mailing or deployment changed in this pass.

## UI polish following the request to unslop

The working screen now uses a compact heading, one grouped control panel, consistent blue actions and a neutral surround around the actual document. The emoji title, checkerboard signature ground, floating pen cursor, card lift effects and oversized opening spacing were removed. Visible field labels, a header-aligned theme control, disabled-state styling and light/dark focus states improve control clarity. The product keeps its existing fonts, blue accent, signature choices and external navigation links; this is a document workspace, not a marketing page.

On narrow screens, entering placement mode brings the document into view. Confirming a signature exits that mode and returns keyboard focus to Save without scrolling away from the mark. Step progress reflects actual placement and successful export rather than treating typed text as a finished signature. Optional manual upload and aggregate-count details use a native keyboard-operable disclosure; the sharing notice, mailing limits and price-review instruction stay visible.

`ui.css` is a required deployment asset alongside `index.html` and `mail-handoff.js`. The local read-only design audit found no unnamed controls, small targets or horizontal overflow across 360, 390, 768 and 1280 pixels in four states. Screenshots were inspected, including dark mode; no hosted design review or accessibility certification is claimed. Very long names still need an appropriately sized placement box for readable output. This direction follows the user's request for less visual clutter; it has not been presented as user-approved final styling.

Release checkout validation: preserved the upstream AGPL license change and Puppeteer update; installed the required Chrome 148 test browser; canonical signer tests and asset checks passed. Fresh-install npm audit reports 10 high advisories in the development browser-tool dependency chain, with zero production npm advisories. This toolchain is not part of the static Pages deployment; its upgrade remains separate from this scoped release. The real-checkout handoff fixture now inspects the actual FormData service level because current Chrome can omit multipart fields from DevTools post data. Mailer lint/build, 67-page layout checks and event/checkout/handoff regressions passed against the isolated mailer checkout.
