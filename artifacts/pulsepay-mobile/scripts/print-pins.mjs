#!/usr/bin/env node
/**
 * Print the SPKI pin set for a host's live certificate chain, to check the constants in
 * `lib/appHardening.ts` against the real chain.
 *
 *   node scripts/print-pins.mjs                     # pulsepay.com.ng
 *   node scripts/print-pins.mjs api.example.com     # any host
 *
 * A pin is base64(SHA-256(DER SubjectPublicKeyInfo)), as compared by OkHttp's `CertificatePinner`
 * and TrustKit. Do not pin the leaf, which renews every 60 to 90 days with a new key. Pin the
 * intermediate and both anchors above it, because which anchor ends the verified chain depends on
 * the device's trust store. Only one pin needs to match.
 */
import tls from 'node:tls';
import crypto from 'node:crypto';

const host = process.argv[2] ?? 'pulsepay.com.ng';
const port = Number(process.argv[3] ?? 443);

/**
 * SPKI pin for a certificate, from its raw DER.
 *
 * Uses `X509Certificate` because `createPublicKey({ key: cert.pubkey })` throws a nested asn1
 * error on EC certificates. The key type is printed too, since an RSA to EC switch usually means
 * the CA changed.
 */
const spkiPin = (cert) => {
  const x509 = new crypto.X509Certificate(cert.raw);
  const der = x509.publicKey.export({ format: 'der', type: 'spki' });
  return {
    pin: crypto.createHash('sha256').update(der).digest('base64'),
    keyType: x509.publicKey.asymmetricKeyType,
    keyDetail:
      x509.publicKey.asymmetricKeyDetails?.namedCurve ??
      (x509.publicKey.asymmetricKeyDetails?.modulusLength
        ? `${x509.publicKey.asymmetricKeyDetails.modulusLength}-bit`
        : ''),
  };
};

await new Promise((resolve, reject) => {
  const socket = tls.connect(
    {
      host,
      port,
      servername: host,
      /* The chain is inspected, not trusted, so print pins even when Node rejects it. */
      rejectUnauthorized: false,
    },
    () => {
      console.log(`\n${host}:${port} — certificate chain\n${'='.repeat(60)}`);

      console.log(`    verified by the system trust store: ${socket.authorized}`);
      if (!socket.authorized) console.log(`    reason: ${socket.authorizationError}`);

      let cert = socket.getPeerCertificate(true);
      const seen = new Set();
      let depth = 0;
      const pins = [];

      // Guarded on `cert.raw`, which is what the pin is actually derived from.
      while (cert && cert.raw && !seen.has(cert.fingerprint256)) {
        seen.add(cert.fingerprint256);
        const cn = cert.subject?.CN ?? JSON.stringify(cert.subject ?? {});
        const role = depth === 0 ? 'leaf' : cert.issuerCertificate === cert ? 'root' : 'int';

        try {
          const { pin, keyType, keyDetail } = spkiPin(cert);
          pins.push({ depth, role, cn, pin, expires: cert.valid_to });
          console.log(`\n[${depth}] ${role.toUpperCase()}  CN=${cn}`);
          console.log(`    issuer : ${cert.issuer?.CN ?? '(self)'}`);
          console.log(`    key    : ${keyType} ${keyDetail}`);
          console.log(`    valid  : ${cert.valid_from} -> ${cert.valid_to}`);
          console.log(`    pin    : ${pin}`);
        } catch (err) {
          /* Report and skip, so one unparseable key does not hide the rest of the chain. */
          console.log(`\n[${depth}] ${role.toUpperCase()}  CN=${cn}`);
          console.log(`    pin    : COULD NOT DERIVE — ${err.message}`);
        }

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
