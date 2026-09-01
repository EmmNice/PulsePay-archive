#!/usr/bin/env node
/**
 * Print the SPKI pin set for a host's live certificate chain.
 *
 * ## Why this script exists
 *
 * `lib/appHardening.ts` shipped a pin described as "extracted from a live TLS handshake
 * against the production host, not invented" which was not in the chain at all. The app was
 * left effectively single-pinned on a root certificate that newer Android trust stores never
 * reach, so on those devices every HTTPS request to pulsepay.com.ng failed pinning — and the
 * crash report that would have said so is itself a request to that host.
 *
 * A comment claiming where a value came from is not evidence. This is: run it, read the
 * pins, compare them to the constants.
 *
 * ## Usage
 *
 *   node scripts/print-pins.mjs                     # pulsepay.com.ng
 *   node scripts/print-pins.mjs api.example.com     # any host
 *
 * ## What a pin is
 *
 * base64(SHA-256(DER-encoded SubjectPublicKeyInfo)) — the same value OkHttp's
 * `CertificatePinner` and TrustKit compare against. It commits to the certificate's KEY,
 * not to the certificate, which is why a renewal that reuses the key keeps the pin valid.
 *
 * ## Which of the printed pins to actually use
 *
 * Not the leaf: it renews every 60–90 days with a new key, so pinning it means the app
 * breaks itself on the CA's schedule. Pin the intermediate and BOTH anchors above it —
 * which anchor terminates the verified chain is a property of the device's trust store, not
 * of the server, and assuming otherwise is what caused the bug this script exists to
 * prevent. Pinning is "at least one must match", so extra pins only increase availability.
 */
import tls from 'node:tls';
import crypto from 'node:crypto';

const host = process.argv[2] ?? 'pulsepay.com.ng';
const port = Number(process.argv[3] ?? 443);

const spkiPin = (cert) => {
  const pub = crypto.createPublicKey({ key: cert.pubkey, format: 'der', type: 'spki' });
  const der = pub.export({ format: 'der', type: 'spki' });
  return crypto.createHash('sha256').update(der).digest('base64');
};

await new Promise((resolve, reject) => {
  const socket = tls.connect(
    {
      host,
      port,
      servername: host,
      /*
       * The chain is being INSPECTED, not trusted. Refusing to print the pins for a host
       * whose certificate Node rejects would make this useless in the one case where it is
       * most needed — a host presenting something unexpected.
       */
      rejectUnauthorized: false,
    },
    () => {
      console.log(`\n${host}:${port} — certificate chain\n${'='.repeat(60)}`);

      let cert = socket.getPeerCertificate(true);
      const seen = new Set();
      let depth = 0;
      const pins = [];

      while (cert && cert.pubkey && !seen.has(cert.fingerprint256)) {
        seen.add(cert.fingerprint256);
        const pin = spkiPin(cert);
        const cn = cert.subject?.CN ?? JSON.stringify(cert.subject ?? {});
        const role = depth === 0 ? 'leaf' : cert.issuerCertificate === cert ? 'root' : 'int';
        pins.push({ depth, role, cn, pin, expires: cert.valid_to });

        console.log(`\n[${depth}] ${role.toUpperCase()}  CN=${cn}`);
        console.log(`    issuer : ${cert.issuer?.CN ?? '(self)'}`);
        console.log(`    expires: ${cert.valid_to}`);
        console.log(`    pin    : ${pin}`);

        depth += 1;
        if (cert.issuerCertificate === cert) break;
        cert = cert.issuerCertificate;
      }

      const pinnable = pins.filter((p) => p.role !== 'leaf');
      console.log(`\n${'='.repeat(60)}`);
      console.log('Paste into PULSEPAY_PUBLIC_KEY_HASHES (leaf deliberately excluded):\n');
      for (const p of pinnable) {
        console.log(`  "${p.pin}", // ${p.role} CN=${p.cn}, expires ${p.expires}`);
      }
      if (pinnable.length < 2) {
        console.log(
          '\nWARNING: fewer than two pinnable certificates. iOS/TrustKit refuses a ' +
            'single-pin configuration, and a single pin cannot survive a CA rotation.',
        );
      }
      console.log('');

      socket.end();
      resolve();
    },
  );
  socket.on('error', reject);
});
