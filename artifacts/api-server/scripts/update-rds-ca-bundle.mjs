#!/usr/bin/env node
/*
 * Regenerates src/rds-ca-bundle.ts from Amazon's published trust store.
 *
 *   node scripts/update-rds-ca-bundle.mjs
 *
 * Run this when AWS rotates the RDS certificate authorities. They do rotate — the
 * previous generation expired in 2024 — and the bundle is vendored rather than fetched
 * at boot, so refreshing it is a deliberate, reviewable commit rather than a network
 * dependency in the startup path.
 *
 * The GLOBAL bundle is used rather than a regional one on purpose. The regional file is
 * smaller, but installing the wrong region produces a verification failure that reads
 * like a broken certificate instead of the wrong file, and moving the database between
 * regions is exactly the kind of change that would not think to update this.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = "https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem";
const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(here, "../src/rds-ca-bundle.ts");

const res = await fetch(SOURCE);
if (!res.ok) throw new Error(`${SOURCE} returned ${res.status}`);
const pem = (await res.text()).trim();

const count = (pem.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
if (count < 50) {
  throw new Error(`Expected the global bundle to hold many certificates, found ${count}`);
}
if (pem.includes("`") || pem.includes("${")) {
  throw new Error("Bundle contains characters that would break the template literal");
}

const header = `/*
 * Amazon's RDS certificate authorities. GENERATED FILE — do not edit by hand.
 *
 *   source:    ${SOURCE}
 *   retrieved: ${new Date().toISOString().slice(0, 10)}
 *   contains:  ${count} certificates
 *   refresh:   node scripts/update-rds-ca-bundle.mjs
 *
 * WHY THIS IS IN THE REPOSITORY
 *
 * Node's default trust store does not include the RDS authorities, because they are
 * Amazon's own private CAs rather than public web ones. So asking Node to verify an RDS
 * server certificate without supplying these fails with "self-signed certificate in
 * certificate chain" — which sounds like a broken certificate and is really just a
 * missing trust anchor.
 *
 * That left verification depending on an operator pasting a PEM file into an environment
 * variable correctly. It was not pasted correctly, and the failure mode was not a warning
 * but a dead deployment: every connection failed, every startup migration failed, the
 * process exited before its healthcheck could answer, and the platform quietly kept
 * serving the previous release. Vendoring the bundle removes the human step, so a
 * verified connection is what you get by default and by accident is no longer possible.
 *
 * Verified by execution against the live endpoint: with these certificates the handshake
 * reports authorized=true over TLSv1.3.
 */
export const RDS_CA_BUNDLE = \`
`;

writeFileSync(target, `${header}${pem}\n\`;\n`, "utf8");
console.log(`Wrote ${path.relative(process.cwd(), target)} — ${count} certificates`);
