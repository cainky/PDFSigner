"""Synthetic release checks. Requires signer :8765 and local mailer :3000.

uv run --no-project --with playwright --with pymupdf python agent/verify-release.py
Production browser origins are served from the two local apps by interception.
Quotes are mocked and all order creation is blocked. No live counters or uploads.
"""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.parse import urlsplit

import pymupdf as fitz
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SIGNER = "https://cainky.github.io/PDFSigner/"
MAILER = "https://mailer.websystems.co"
LOCAL_MAILER = os.environ.get("MAILER_BASE", "http://localhost:3000")
assert urlsplit(LOCAL_MAILER).hostname in {"localhost", "127.0.0.1"}, "Local mailer only"


def cli(*args):
    result = subprocess.run(
        [shutil.which("node"), str(ROOT / "bin/pdfsigner-agent.cjs"), *args],
        check=True, capture_output=True, text=True,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    assert not result.stderr
    return json.loads(result.stdout)


def independent_render(source, folder):
    request = folder / "request.json"
    box = {"page": 1, "x": 100, "y": 100, "width": 200, "height": 30}
    request.write_text(json.dumps({
        "input_path": str(source), "bundle_path": str(folder / "review"),
        "signature": {"type": "text", "text": "Synthetic Signer gyp"},
        "placements": [box],
    }))
    prepared = cli("prepare", "--request", str(request))
    output = folder / "approved.pdf"
    cli("finalize", "--bundle", prepared["bundle_path"], "--approved-digest",
        prepared["approval_digest"], "--output", str(output),
        "--authorization-mode", "per_document", "--authorization-reference",
        "Synthetic release fixture only")
    with fitz.open(source) as before, fitz.open(output) as after:
        assert "SYNTHETIC FILLED VALUE" in after[0].get_text()
        assert "Synthetic Signer gyp" in after[0].get_text()
        assert next(after[0].widgets()).field_value == "SYNTHETIC FILLED VALUE"
        a = before[0].get_pixmap(matrix=fitz.Matrix(2, 2), colorspace=fitz.csGRAY)
        b = after[0].get_pixmap(matrix=fitz.Matrix(2, 2), colorspace=fitz.csGRAY)
        assert (a.width, a.height) == (b.width, b.height)
        a_bytes, b_bytes = a.samples, b.samples
        outside_error = outside_count = ink = 0
        for y in range(a.height):
            for x in range(a.width):
                offset = y * a.width + x
                inside = 100 <= (x + .5) / 2 <= 300 and 100 <= before[0].rect.height - (y + .5) / 2 <= 130
                if inside:
                    ink += b_bytes[offset] < 100 and a_bytes[offset] > 200
                else:
                    outside_error += abs(a_bytes[offset] - b_bytes[offset])
                    outside_count += 1
        assert ink > 100 and outside_error / outside_count < .1
        print(json.dumps({"independent_renderer": "MuPDF", "outside_mean_error": outside_error / outside_count, "new_signature_ink": ink, "filled_field_preserved": True}))


def browser_flow(engine, executable, source, folder):
    browser = engine.launch(headless=True, executable_path=str(executable))
    try:
        context = browser.new_context(accept_downloads=True)
        metrics, quoted = [], []

        def route_request(route):
            url = route.request.url
            parsed = urlsplit(url)
            if parsed.hostname == "cainky.github.io":
                if not parsed.path.startswith("/PDFSigner/"):
                    route.abort()
                    return
                local = "http://localhost:8765/" + parsed.path.removeprefix("/PDFSigner/")
                response = route.fetch(url=local)
                route.fulfill(response=response)
            elif parsed.hostname == "mailer.websystems.co":
                if parsed.path == "/api/pdfsigner/events":
                    metrics.append(json.loads(route.request.post_data))
                    route.fulfill(status=204, headers={"Access-Control-Allow-Origin": "https://cainky.github.io"})
                elif parsed.path == "/api/orders/quote":
                    body = route.request.post_data_buffer
                    assert b"signed_document.pdf" in body and b"%PDF-" in body and b"registered" in body
                    quoted.append(body)
                    route.fulfill(status=200, content_type="application/json", body='{"pageCount":1,"amount_cents":2900}')
                elif parsed.path.startswith("/api/"):
                    route.fulfill(status=503, content_type="application/json", body='{"error":"Synthetic test blocks order creation"}')
                else:
                    local_path = parsed.path if parsed.path.startswith("/_next/") else "/mailer" + parsed.path.rstrip("/")
                    response = route.fetch(url=LOCAL_MAILER + local_path + ("?" + parsed.query if parsed.query else ""))
                    route.fulfill(response=response)
            elif parsed.hostname in {"cdnjs.cloudflare.com", "fonts.googleapis.com", "fonts.gstatic.com"}:
                route.continue_()
            else:
                route.abort()

        context.route("**/*", route_request)
        page = context.new_page()
        page.goto(SIGNER, wait_until="networkidle")
        page.locator("#file-input").set_input_files(source)
        page.wait_for_function("document.querySelector('#page-info').textContent.includes('Page 1 of 1')")
        page.locator("#signature-input").fill("Synthetic Release Signer")
        page.locator("#stamp-btn").click()
        canvas = page.locator("#pdf-canvas")
        canvas.click(position={"x": 220, "y": 300})
        page.locator(".confirm-signature-btn").click()
        with page.expect_download() as download:
            page.locator("#save-btn").click()
        signed = folder / (engine.name + "-browser-signed.pdf")
        download.value.save_as(signed)
        page.wait_for_function("!document.querySelector('#mail-panel').hidden")
        retained = page.locator("#signed-download").get_attribute("href")
        exported = signed.read_bytes()
        with fitz.open(signed) as document:
            assert len(document) == 1
            pix = document[0].get_pixmap(matrix=fitz.Matrix(2, 2), colorspace=fitz.csGRAY)
            with fitz.open(source) as original:
                reference = original[0].get_pixmap(matrix=fitz.Matrix(2, 2), colorspace=fitz.csGRAY)
            assert (pix.width, pix.height) == (reference.width, reference.height)
            before, after = reference.samples, pix.samples
            # Original text and filled form occupy the top 180 points; the
            # signature is placed below them. Compare the independent renders.
            original_ink = [i for i in range(pix.width * 360) if before[i] < 100]
            assert len(original_ink) > 100
            lost_fraction = sum(after[i] > 220 for i in original_ink) / len(original_ink)
            assert lost_fraction < .05, "Browser export lost original text or filled-form ink"
        with page.expect_popup() as opened:
            page.locator("#mail-btn").click()
        mail = opened.value
        mail.wait_for_function("document.querySelector('form')?.textContent.includes('$29.00')")
        assert mail.locator("form").inner_text().count("signed_document.pdf") == 1
        assert "Registered" in mail.locator("button[aria-pressed=true]").inner_text()
        assert mail.locator("input[type=checkbox]:checked").count() == 0
        assert mail.locator("button[type=submit]").is_disabled()
        assert mail.evaluate("window.opener === null && location.hash === ''")
        assert quoted and exported in quoted[0], "The exact signed export must reach the real checkout"
        assert page.locator("#signed-download").get_attribute("href") == retained
        retained_bytes = page.evaluate("async url => Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer()))", retained)
        assert bytes(retained_bytes) == exported
        assert all(set(event) == {"event"} for event in metrics)
        print(json.dumps({"browser": engine.name, "upload_sign_export_real_checkout": "pass", "exact_bytes": True, "consent_unchecked": True, "retained_download": True, "independent_render_lost_ink_fraction": lost_fraction, "quote": "mocked", "live_orders": 0}))
        context.unroute_all(behavior="wait")
        context.close()
    finally:
        browser.close()


def main():
    with tempfile.TemporaryDirectory(prefix="pdfsigner-release-") as directory:
        folder = Path(directory)
        source = folder / "synthetic.pdf"
        document = fitz.open()
        page = document.new_page(width=595, height=842)
        page.insert_text((45, 80), "Synthetic original document", fontsize=18)
        widget = fitz.Widget()
        widget.field_name = "synthetic-account"
        widget.field_type = fitz.PDF_WIDGET_TYPE_TEXT
        widget.field_value = "SYNTHETIC FILLED VALUE"
        widget.rect = fitz.Rect(45, 110, 340, 145)
        page.add_widget(widget)
        document.save(source)
        document.close()
        independent_render(source, folder)
        cache = Path(os.environ["LOCALAPPDATA"]) / "ms-playwright"
        with sync_playwright() as playwright:
            chromium = sorted(cache.glob("chromium-*/chrome-win*/chrome.exe"), key=lambda p: p.stat().st_mtime)[-1]
            firefox = sorted(cache.glob("firefox-*/firefox/firefox.exe"), key=lambda p: p.stat().st_mtime)[-1]
            browser_flow(playwright.chromium, chromium, source, folder)
            browser_flow(playwright.firefox, firefox, source, folder)


if __name__ == "__main__":
    main()
