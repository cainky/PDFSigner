// No PDF, filename, signature text, address or visitor identifier enters metrics.
(() => {
    const origin = 'https://mailer.websystems.co';
    const panel = document.getElementById('mail-panel');
    const button = document.getElementById('mail-btn');
    const status = document.getElementById('mail-status');
    const download = document.getElementById('signed-download');
    let signed = null;
    let downloadUrl = null;
    let eligible = false;
    let cancelTransfer = () => {};

    function count(event) {
        if (navigator.doNotTrack === '1' || navigator.globalPrivacyControl === true) return;
        fetch(`${origin}/api/pdfsigner/events`, {
            method: 'POST', mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
            headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ event }), keepalive: true
        }).catch(() => {}); // Measurement must never block signing or mailing.
    }

    window.signedMail = {
        setPendingPlacement(pending) {
            if (!signed) return;
            cancelTransfer();
            button.disabled = pending || !eligible;
            status.textContent = pending
                ? 'Confirm or cancel the pending signature before mailing. Your previous signed download is still available.'
                : eligible ? 'Your signed PDF is ready. Keep a copy before continuing.'
                    : 'Mailer accepts up to 5 pages and 4 MB. Your signed PDF is still available to download.';
        },
        invalidate() {
            cancelTransfer();
            signed = null;
            eligible = false;
            panel.hidden = true;
            if (downloadUrl) URL.revokeObjectURL(downloadUrl);
            downloadUrl = null;
        },
        complete(blob, pages, hasSignatures) {
            this.invalidate();
            if (!hasSignatures) return;
            signed = blob;
            downloadUrl = URL.createObjectURL(blob);
            download.href = downloadUrl;
            panel.hidden = false;
            eligible = pages <= 5 && blob.size <= 4 * 1024 * 1024;
            button.disabled = !eligible;
            status.textContent = button.disabled
                ? 'Mailer accepts up to 5 pages and 4 MB. Your signed PDF is still available to download.'
                : 'Your signed PDF is ready. Keep a copy before continuing.';
            count('signature_completed');
        }
    };

    button.addEventListener('click', () => {
        if (!signed || button.disabled) return;
        count('mail_clicked');
        const blob = signed;
        const token = crypto.randomUUID();
        let target;
        let sent = false;
        let active = true;
        const finish = (message) => {
            if (!active) return;
            active = false;
            clearTimeout(timeout);
            clearInterval(closedCheck);
            window.removeEventListener('message', receive);
            button.disabled = false;
            status.textContent = message;
            cancelTransfer = () => {};
        };
        const receive = async (event) => {
            if (event.origin !== origin || event.source !== target || event.data?.token !== token) return;
            if (event.data.type === 'pdfsigner:ready' && !sent) {
                sent = true;
                try {
                    const bytes = await blob.arrayBuffer();
                    if (!active) return;
                    target.postMessage({ type: 'pdfsigner:file', token, bytes }, origin, [bytes]);
                } catch {
                    finish('Could not transfer the PDF. Use Download signed PDF again, then upload it in mailer.');
                }
            } else if (event.data.type === 'pdfsigner:received') {
                finish('PDF transferred. Review the file, address and price in mailer before paying.');
            } else if (event.data.type === 'pdfsigner:cancelled') {
                finish('Transfer cancelled because another PDF was selected in mailer. Use Download signed PDF again to keep your signed copy.');
            } else if (event.data.type === 'pdfsigner:rejected') {
                finish('Mailer could not receive the PDF. Use Download signed PDF again, then upload it manually.');
            }
        };
        window.addEventListener('message', receive);
        const timeout = setTimeout(() => finish('Transfer timed out. Use Download signed PDF again and upload it in mailer, or try again.'), 30000);
        const closedCheck = setInterval(() => {
            if (target?.closed) finish('Mailer was closed. Use Download signed PDF again to keep your signed copy.');
        }, 500);
        cancelTransfer = () => finish('');
        button.disabled = true;
        status.textContent = 'Opening mailer and transferring your signed PDF...';
        // Fragment contains only an ephemeral handshake nonce. No document goes in a URL.
        try {
            target = window.open(`${origin}/#pdfsigner=${token}`, '_blank');
        } catch {
            finish('Could not open mailer. Use Download signed PDF again, then upload it manually.');
            return;
        }
        if (!target) finish('The mailer tab was blocked. Allow popups and try again, or use Download signed PDF again and upload it in mailer.');
    });
})();
