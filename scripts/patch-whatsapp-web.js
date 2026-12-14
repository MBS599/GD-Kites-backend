#!/usr/bin/env node
/**
 * QR fix for whatsapp-web.js until upstream releases it (npm postinstall).
 *
 * Current WhatsApp Web paints the pairing QR as a URL-prefixed [data-ref] value; the
 * library rebuilds it from Conn.ref instead, and the phone then can't link (QR keeps
 * refreshing, "auth timeout", or LOGOUT right after "loading 100%").
 * Same change as upstream PR wwebjs/whatsapp-web.js#202009 (issue #202000).
 *
 * Idempotent; prints a warning and leaves the file alone when the library code
 * doesn't match (e.g. after an upgrade that already has the fix).
 */
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const MARK = '/* gdkites: painted QR */';
let file;
try {
  file = join(require.resolve('whatsapp-web.js/package.json').replace(/package\.json$/, ''), 'src', 'Client.js');
} catch {
  process.exit(0); // not installed (e.g. production deps only)
}
let src = readFileSync(file, 'utf8');
if (src.includes(MARK)) process.exit(0);

const replacements = [
  [
    `                        const onRefChange = (_, ref) => {
                            if (ref == null) return;
                            window.onQRChangedEvent(getQR(ref));
                        };

                        window.onQRChangedEvent(
                            getQR(window.require('WAWebConnModel').Conn.ref),
                        ); // initial qr`,
    `                        ${MARK}
                        let lastQR = null;
                        let paintedQRSeen = false;
                        const emitQR = (code) => {
                            if (!code || code === lastQR) return;
                            lastQR = code;
                            window.onQRChangedEvent(code);
                        };
                        const emitPaintedQR = () => {
                            const holder = document.querySelector('[data-ref]');
                            const code = holder?.getAttribute('data-ref');
                            if (!code || !holder.querySelector('canvas')) return false;
                            paintedQRSeen = true;
                            emitQR(code);
                            return true;
                        };

                        const onRefChange = (_, ref) => {
                            if (ref == null) return;
                            if (!emitPaintedQR() && !paintedQRSeen) emitQR(getQR(ref));
                        };

                        if (!emitPaintedQR()) {
                            const ref = window.require('WAWebConnModel').Conn.ref;
                            if (ref) emitQR(getQR(ref));
                        } // initial qr
                        const qrObserver = new MutationObserver(() => {
                            emitPaintedQR();
                        });
                        qrObserver.observe(document.body, {
                            subtree: true,
                            childList: true,
                            attributes: true,
                            attributeFilter: ['data-ref'],
                        });`,
  ],
  [
    `                            .BackendEventBus.on('open_socket_stream', () => {
                                window`,
    `                            .BackendEventBus.on('open_socket_stream', () => {
                                qrObserver.disconnect();
                                window`,
  ],
];

// Line endings may differ by platform.
const eol = src.includes('\r\n') ? '\r\n' : '\n';
for (const [from, to] of replacements) {
  const f = from.replace(/\n/g, eol);
  if (!src.includes(f)) {
    console.warn('patch-whatsapp-web: library code changed; QR patch NOT applied. Check whatsapp-web.js upstream.');
    process.exit(0);
  }
  src = src.replace(f, to.replace(/\n/g, eol));
}
writeFileSync(file, src);
console.log('patch-whatsapp-web: QR fix applied.');
