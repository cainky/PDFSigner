# PDFSigner to Registered Mail

Implemented and validated on 2026-12-03. The user subsequently authorized publication. Deploy the mailer receiver first, then PDFSigner. Release checkouts preserve unrelated pending changes; current validation and rollout notes are in RELEASE-CHECKS.md.

## Scope

The completion action appears after a successful export containing at least one placed signature. The exact exported Blob is retained as a download and transferred to a new mailer tab after the user clicks. Files over five pages or 4 MB keep their download but cannot use the action. Mailer checks PDF validity, page count and page size through its existing quote API, selects Registered, and requires recipient details, terms and its existing acknowledgement before payment. A failed signature render now fails export instead of silently omitting the signature. Editing signatures or loading another document invalidates the old completion action.

The browser protocol checks the destination/source window, exact origins, a random per-attempt nonce and message type. Receiver also bounds the file and checks the PDF header. Only the nonce enters a URL fragment; no PDF, name, address or document identifier enters a URL or browser storage. The receiver removes the fragment and severs its opener after receipt. Acknowledgement means received in memory, not validated, purchased or mailed. On blocked popup, closed tab, transfer timeout, validation or checkout failure, the signer download remains available. Retained browser data is lost on closing or refreshing its tab; the downloaded copy is the durable fallback.

## Current integration evidence

Read-only requests on 2026-12-03 returned HTTP 200 and `{"ok":true}` from https://mailer.websystems.co/api/health. https://mailer.websystems.co/v1/pricing listed CAD 2900 for Registered, five A4 pages, black and white printing, and Canadian destinations. Source inspection confirms 4 MB, A4-size validation with US Letter tolerance, existing quote/order/Stripe checkout, and manual print/post fulfilment. These checks do not prove postal fulfilment, carrier acceptance or a real payment; none was attempted.

No form-specific landing pages, testimonials, outreach or legal-service claims were added. Official legal service rules were not researched, so this implementation makes no promise that mailing satisfies any particular rule or deadline. Existing mailer legal acknowledgement is unchanged. Existing rasterized export and XFA limitations also remain.

## Counts

Websystems adds `/api/pdfsigner/events` on the mailer host. Its new table, `pdfsigner_daily_counts`, is created on first accepted event using the existing database connection. No environment variables beyond existing mailer database configuration are required. Only allowlisted events and daily UTC aggregate counts are stored. Payloads are bounded to 80 bytes, unknown fields are rejected, and browser privacy opt-outs are respected in both client and endpoint. No event rows, IPs, user agents, filenames, document contents, signatures, addresses, session identifiers or cookies are stored by this feature. Infrastructure access logs and existing mailer/hosting analytics have their own policies; the existing quote/order processing is separate from these counters.

Read counts through an authorized database connection:

```sql
SELECT day, event, count
FROM pdfsigner_daily_counts
WHERE day >= (now() AT TIME ZONE 'UTC')::date - 13
ORDER BY day, event;
```

Events are best effort, with no retries or fingerprint-based deduplication. Each successful signed export counts, including repeats. Mail counts are click attempts, including blocked popups and retries. Unsigned exports and failed signing attempts do not count. Privacy settings, blockers, network failures and an unavailable database can undercount. The public endpoint can be spoofed by a non-browser client, so totals are directional, not billing-grade. The GitHub Pages origin is shared by that account's projects. The endpoint requires that exact origin but cannot authenticate a visitor or prove a signature happened. No public reporting endpoint was added.

## Validation and rollout

Run PDFSigner's `npm test` with its existing port 8765 server, and `node mail-handoff.test.js`. For the real checkout UI test, run websystems on port 3000 and set `MAILER_BASE=http://localhost:3000`; quote and checkout responses are mocked, so the test creates no order or charge. The test otherwise uses two local origins and the actual browser handoff scripts, substituting only production origins. It checks exact bytes, forged message rejection, receipt acknowledgement, blocked popup and timeout recovery, download retention, limits, unsigned exports, privacy opt-out and completion-panel geometry at four widths. The existing page has some mobile overflow in the script-free fixture; the new panel fits the viewport and does not increase that overflow.

In websystems run `node scripts/pdfsigner_events.test.cjs`, targeted ESLint, `pnpm build`, `pnpm start` and `pnpm layout`. Event tests mock database calls to verify validation, aggregate SQL and outage responses; no production metrics are written. The existing database schema and previously pending mailer API changes were not edited.

Better Design system search, UI and UX principles, review rules, comprehension and rendered-spacing calls all returned HTTP 402 `AGENT_QUOTA_EXHAUSTED`. Local rendered DOM checks are available, but this work has not completed the requested Better Design review. Restore that account's quota to run its review before release.

Initial local results: PDFSigner `npm test` passed 26 of 26 checks. The handoff browser test passed, including the real mailer form with quote/payment responses mocked. Websystems aggregate-event tests, `pnpm lint`, and `pnpm build` passed. Its `pnpm layout` passed 62 pages at four widths. SQL storage was mocked in the new event tests; local database-backed order/charge fulfilment was not run because this checkout has no local `DATABASE_URL`. No live counter, order, payment or mailing was created.

## Critical self-review follow-up

The first tests missed two substantive state-handling bugs. First, a failed replacement PDF load revoked the retained signed download and cleared placed signatures before validating the new document. Replacement files are now prepared separately and only a successful latest selection commits the new editor state. A slower earlier file cannot overwrite a later selection. Failed replacements retain the previous document, signatures, file label and signed download.

Second, asynchronous export read mutable document and signature state. Navigating to another document or changing placed signatures during export could change its inputs. Export now takes a document/signature snapshot and checks the editor revision before publishing or offering the result. A concurrent document or signature change aborts export with an instruction to save again. It does not create a completion action or count a successful export. Existing exports are still rasterized and require visual checking, especially for XFA forms.

Regression tests now exercise failed replacement preservation, changes through the real clear-signatures action during export, and overlapping file selections. The saved-file test now requires both background and signature image resources, uses a fresh temporary download directory, and fails when no export is downloaded. This still does not prove the signature is placed correctly on every PDF or that an XFA form's filled fields survive rasterization. The original PDFSigner test runner now intercepts metric requests rather than contacting the production event endpoint. Prior local-origin requests would have been rejected by the endpoint's origin check, but should have been isolated in the test from the start. These tests do not replace the outstanding production smoke test, real database exercise or blocked Better Design review.

Follow-up validation: `npm test` passed all 29 checks, `node mail-handoff.test.js` passed the local browser protocol and responsive-panel checks, the aggregate-event test passed, and `git diff --check` passed. No websystems implementation files were changed during this follow-up. Its earlier full build/lint/layout results have not been rerun against unrelated concurrent changes.

## Checkout and database self-review

Three browser regressions were reproduced before fixes: a delayed signed-PDF handoff overwrote a manual file selection, a malformed successful quote displayed `$NaN`, and the same PDF could not be reliably reselected after a network failure because the file chooser retained its value. Manual selection now explicitly cancels the pending handoff and leaves the chosen file in place. Both tabs handle cancellation and rejected transfers without discarding the signed download. Quote responses must contain positive safe integers for page count and cents. Error payloads are treated as strings only. The file chooser is reset after reading its File so choosing that file again retries the quote while keeping the selected File in memory.

The submit handler also enforces the existing readiness and consent conditions directly. Successful checkout responses require a parseable HTTPS URL, or an HTTP URL on the same local origin for mock checkout. Missing or invalid destinations leave the file and form available with an error, rather than navigating to an invalid destination. A browser regression covers malformed checkout success. A separate delayed-response test confirms an earlier Standard quote cannot overwrite the later Registered quote.

New tests: `node mailer-checkout.test.js` runs five local browser regressions with quote/payment responses intercepted. The handoff browser test now also exercises receiver cancellation and rejection across two local origins. These tests never initiate live uploads or payments.

Real storage is now verified locally. A disposable PostgreSQL 16 container on localhost was used with an explicitly configured local mailer. `scripts/pdfsigner_events_db.test.cjs` verified first-request schema creation, 20 concurrent increments, exact daily totals, rejected extra fields and origins, DNT/GPC opt-outs, and the aggregate table's three columns. It verified that those metric requests created zero orders and zero IP rate-limit records. This test requires a fresh local database named `pdfsigner_review`, `PDFSIGNER_DB_TEST_URL` pointing to it, and a local app using that same database; it refuses non-local destinations and never deletes pre-existing data. The test container and local servers were stopped after validation.

Setting `MAILER_BASE=http://localhost:3000` for `npm test` also sent the actual signed export produced by PDFSigner to the real local quote API. It was accepted for Registered Mail. That optional integration run passed all 30 checks, compared with 29 without the local quote check. Existing quote rate limiting is separate from metrics and can record a local test IP. A final database query confirmed zero orders after all checks. No payment or mailing was attempted.

Current validation: the five checkout regressions, handoff browser tests including the real form with quote/payment responses mocked, real PostgreSQL counter test, aggregate-event unit test, `pnpm lint`, `pnpm build`, `pnpm layout` (62 pages at four widths), and both repositories' whitespace checks passed. Better Design principles and review calls still returned HTTP 402 quota exhaustion. Production browser transfer, actual payment/fulfilment, other browser engines, and XFA visual fidelity remain unverified. Nothing was deployed.

## Checkout stability and pending-signature review

| ID | Required outcome | Pass condition | Evidence | Result |
| --- | --- | --- | --- | --- |
| R1 | Checkout details stay consistent with the pending request | File, service, address and consent controls are disabled until checkout fails or navigates; failure restores them | Local checkout browser regression | Pass |
| R2 | A pending signature cannot be silently omitted | Save requires confirmation or cancellation, including when placement starts during rendering; previous download stays available and the old mail action is temporarily disabled | PDFSigner browser regressions 29 and 30 | Pass |
| R3 | Required external design review | Better Design principles, comprehension and spacing tools complete successfully | Tool calls returned HTTP 402 quota exhaustion | Blocked |

Baseline: checkout allowed file, service, recipient and consent edits while a request for earlier values was pending. A held-request browser test reproduced this. Checkout now uses a native disabled fieldset with `aria-busy` while submitting. A synchronous submission guard also rejects duplicate requests before React updates the button. On failure the original file remains selected and editing is restored. Styling and existing components are preserved.

Baseline: Save exported confirmed signatures while silently omitting a visible unconfirmed placement. A second regression proved that checking only at the start of Save was insufficient: a new placement could begin during asynchronous rendering and the export still published. Save now checks for pending placement both before rendering and immediately before publishing. Starting placement also disables the previous mail action while retaining its download. Cancelling placement restores that action; confirming a changed signature invalidates the older completion action as before.

Validation for this pass: `npm test` passed 31 checks without the optional live local quote check. All six checkout browser regressions passed against the rebuilt app, including controls disabled during a held request and restored after its failure. Handoff browser tests and the real-form test with mocked quote/payment responses passed. `pnpm lint`, `pnpm build`, `pnpm layout` (62 pages at four widths), syntax checks and both repositories' whitespace checks passed. The counter implementation did not change; its previous real PostgreSQL result remains applicable and was not repeated. Local test servers were stopped. No deployment, order, payment, mailing or outreach occurred. Better Design review remains blocked, and the previously listed production/browser/XFA validation gaps remain open.

## Form fidelity review

| ID | Required outcome | Pass condition | Evidence | Result |
| --- | --- | --- | --- | --- |
| F1 | Existing filled form content survives export and rotation | Synthetic filled text and checkbox retain page dimensions, rendered error below 3 intensity levels and under 2 percent lost dark pixels outside the signature area; inspect resulting PNGs | `pdf-fidelity.test.js` | Pass for the two fixtures |
| F2 | Unsupported XFA content is not silently lost | Real XFA-only fixture is identified and either accurately exported or rejected with recovery instructions while retaining the previous download | `pdf-fidelity.test.js` | Pass for the XFA-only fixture |

The upright and 90-degree fixtures preserve filled text, a checked checkbox and page dimensions. Comparisons use the same 2x raster grid as export, with the signature area excluded. The initial native-1x comparison mixed different glyph antialiasing grids and was unsuitable for measuring lost text pixels; matching grids corrected the measurement without changing the thresholds. Both fixtures then had zero lost dark pixels. Source and exported PNGs were inspected visually. The final evidence images are under `C:/Users/kylec/AppData/Local/Temp/pdfsigner-review-evidence-35ed7df1a1b546f8be78c159906f52c7/`. These are synthetic test artifacts, not customer documents or a delivered PDF.

The XFA fixture was checked to contain real XFA HTML content with its known synthetic value. Its canvas render contained zero dark pixels. Before the fix, the app accepted it as prepared for signing. It now rejects `candidate.isPureXfa` before committing a replacement and shows instructions to print a copy to PDF in a PDF viewer, check the fields, then upload that copy. The old document and signed download remain intact. This is an explicit limitation, not full XFA support. Mozilla's pinned [PDF.js API](https://github.com/mozilla/pdf.js/blob/v3.11.174/src/display/api.js) exposes pure-XFA detection and its HTML content separately, and [the XFA rendering layer](https://github.com/mozilla/pdf.js/blob/v3.11.174/src/display/xfa_layer.js) uses HTML. The regression fixture's activation conditions follow [PDF.js core](https://github.com/mozilla/pdf.js/blob/v3.11.174/src/core/document.js).

This pass uses the application's pinned PDF.js for both reference and exported renders. Poppler is not installed here, so there is no independent rendering-engine validation. The two synthetic AcroForm samples do not establish fidelity for all forms, mixed XFA/static documents, every rotation, stale appearance streams or government templates. The existing rasterized export is intentionally retained. Broader form support requires separate evidence; it should not be advertised from these results.

Validation: `node pdf-fidelity.test.js` passed both filled-form comparisons and XFA-only rejection with download preservation; the final source/export PNGs were inspected. `npm test` passed all 31 checks, `node mail-handoff.test.js` passed its local browser checks, and syntax/whitespace checks passed. Websystems code and metrics did not change, so their previously passing gates were not repeated. Better Design guidance and review attempts still failed with quota exhaustion. No customer documents, orders, payments, mailings, outreach or deployment were involved. The local server was stopped after testing.

After deploying websystems, check the new endpoint with a synthetic allowlisted event only if intentionally adding that count is acceptable, then deploy PDFSigner. A production browser smoke test of transfer, price validation and cancellation before payment remains necessary. Do not count local test results as live launch evidence.

The subsequent [release checks](RELEASE-CHECKS.md) add real local app-to-checkout tests in Chromium and Firefox, independent MuPDF rendering, local UI review and mobile placement fixes. They supersede the earlier absence of independent rendering evidence for those specific synthetic fixtures, while retaining the broader compatibility and production limitations above.
