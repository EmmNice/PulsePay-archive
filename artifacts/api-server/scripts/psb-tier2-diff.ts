/**
 * Compare the 9PSB Tier 2 upgrade request we send against the provider's collection.
 *
 * `docs/9psb-waas.postman.json` is the reference. The script runs the real
 * `PsbAdapter.upgradeWalletTier` and captures the request at `fetch`, so it compares the wire body.
 *
 * DRY (default) stubs fetch and exits non-zero on a missing or extra field. No credentials needed.
 *
 *     pnpm tsx scripts/psb-tier2-diff.ts
 *
 * LIVE sends to the 9PSB sandbox. Needs PSB_BASE_URL, PSB_WAAS_USERNAME, PSB_WAAS_PASSWORD,
 * PSB_WAAS_CLIENT_ID, PSB_WAAS_CLIENT_SECRET and a provisioned sandbox account number and BVN.
 * PII and secrets are redacted in all output.
 *
 *     PSB_LIVE=1 PSB_TEST_ACCOUNT_NUMBER=... PSB_TEST_BVN=... \
 *       pnpm tsx scripts/psb-tier2-diff.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const LIVE = process.env.PSB_LIVE === "1";

// Reference body from the provider's collection.
const collection = JSON.parse(
  readFileSync(join(ROOT, "docs", "9psb-waas.postman.json"), "utf8"),
);

function findRequest(name: string): any {
  let hit: any = null;
  const walk = (items: any[]) => {
    for (const it of items ?? []) {
      if (it.item) walk(it.item);
      else if (it.request && it.name?.toLowerCase().trim() === name) hit = it;
    }
  };
  walk(collection.item);
  return hit;
}

const upgradeReq = findRequest("wallet upgrade");
if (!upgradeReq) {
  console.error("Could not find 'wallet Upgrade' in the collection.");
  process.exit(1);
}
const referenceBody: Record<string, string> = JSON.parse(upgradeReq.request.body.raw);
const referenceUrl = String(upgradeReq.request.url?.raw ?? upgradeReq.request.url);

/*
 * In DRY mode placeholders pass the `psbWaasEnabled` gate. It is computed at module load, so set
 * these before the dynamic import below.
 */
const requiredLiveVars = [
  "PSB_BASE_URL",
  "PSB_WAAS_USERNAME",
  "PSB_WAAS_PASSWORD",
  "PSB_WAAS_CLIENT_ID",
  "PSB_WAAS_CLIENT_SECRET",
] as const;

if (LIVE) {
  const absent = requiredLiveVars.filter((v) => !process.env[v]);
  if (absent.length) {
    console.error("LIVE mode needs these environment variables, which are not set:");
    for (const v of absent) console.error("  - " + v);
    console.error("\nThe Postman collection ships them EMPTY, so they must come from 9PSB.");
    process.exit(2);
  }
} else {
  process.env.PSB_BASE_URL ||= "https://sandbox.invalid";
  process.env.PSB_WAAS_USERNAME ||= "dry-run";
  process.env.PSB_WAAS_PASSWORD ||= "dry-run";
  process.env.PSB_WAAS_CLIENT_ID ||= "dry-run";
  process.env.PSB_WAAS_CLIENT_SECRET ||= "dry-run";
}

// Intercept the outbound request, or observe it in LIVE mode.
interface Seen {
  url: string;
  body: Record<string, unknown>;
  status?: number;
  responseBody?: string;
}
let upgradeSeen: Seen | null = null;
let authSeen = false;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(typeof input === "string" ? input : input?.url ?? input);
  const isAuth = url.includes("/authenticate");
  const isUpgrade = url.includes("/wallet_upgrade");

  if (isAuth) authSeen = true;

  if (isUpgrade) {
    upgradeSeen = { url, body: JSON.parse(String(init.body ?? "{}")) };
  }

  if (LIVE) {
    const res = await realFetch(input, init);
    if (isUpgrade) {
      const clone = res.clone();
      upgradeSeen!.status = res.status;
      upgradeSeen!.responseBody = await clone.text();
    }
    return res;
  }

  // DRY: satisfy the client without any network.
  if (isAuth) {
    return new Response(JSON.stringify({ accessToken: "dry-token", expiresIn: 3600 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(
    JSON.stringify({ status: "SUCCESS", message: "dry run — not sent", data: {} }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}) as typeof fetch;

/*
 * A valid 96x96 JPEG fixture. 9PSB decodes the images server-side and rejects invalid ones with
 * `responseCode 96` ("Bogus Huffman table definition").
 */
const TINY_JPEG = readFileSync(
  join(ROOT, "scripts", "fixtures", "sample-document.jpg.base64"),
  "utf8",
).trim();

const { PsbAdapter } = await import("../src/payment/adapters/PsbAdapter.js");
const adapter: any = new (PsbAdapter as any)();

/*
 * A complete Tier 2 bundle with the fields the clients collect. In LIVE mode use a provisioned
 * sandbox wallet, or 9PSB rejects on the prerequisite rather than the payload.
 */
const result = await adapter.upgradeWalletTier({
  accountNumber: process.env.PSB_TEST_ACCOUNT_NUMBER ?? "1100040229",
  bvn: process.env.PSB_TEST_BVN ?? "22222222222",
  nin: process.env.PSB_TEST_NIN ?? "12345678901",
  accountName: process.env.PSB_TEST_ACCOUNT_NAME ?? "ADA OBI",
  phoneNumber: process.env.PSB_TEST_PHONE ?? "08030000000",
  tier: "2",
  email: process.env.PSB_TEST_EMAIL ?? "ada@example.com",
  documents: {
    idType: "1",
    idNumber: process.env.PSB_TEST_NIN ?? "12345678901",
    idIssueDate: "2020-01-15",
    userPhoto: TINY_JPEG,
    idCardFront: TINY_JPEG,
    idCardBack: TINY_JPEG,
    customerSignature: TINY_JPEG,
    utilityBill: TINY_JPEG,
    houseNumber: "14B",
    streetName: "Adeola Odeku Street",
    state: "Lagos",
    city: "Victoria Island",
    localGovernment: "Eti Osa",
    pep: "false",
    nearestLandmark: "Opposite Zenith Bank",
    placeOfBirth: "Enugu",
  },
});

if (!upgradeSeen) {
  console.error("No wallet_upgrade request was made. The adapter rejected the fixture first:");
  console.error("  status :", result?.status);
  console.error("  message:", result?.message);
  console.error("  meta   :", JSON.stringify(result?.meta ?? {}));
  process.exit(1);
}

const seen: Seen = upgradeSeen;
const ours = seen.body;
const refKeys = Object.keys(referenceBody);
const ourKeys = Object.keys(ours);

const PII = new Set(["bvn", "nin", "idNumber", "phoneNumber", "email", "accountName", "accountNumber"]);
const redact = (k: string, v: unknown): string => {
  if (v === undefined) return "(absent)";
  const s = String(v);
  if (PII.has(k)) return s ? `<redacted:${s.length} chars>` : '""';
  if (/^BASE64_/.test(s) || s.length > 48) return `<base64/long:${s.length} chars>`;
  return JSON.stringify(s);
};

const missing = refKeys.filter((k) => !(k in ours) || ours[k] === undefined);
const extra = ourKeys.filter((k) => !refKeys.includes(k) && ours[k] !== undefined);

console.log(`9PSB wallet_upgrade — reference vs generated  [${LIVE ? "LIVE" : "DRY"}]`);
console.log("reference url :", referenceUrl);
console.log("our url       :", seen.url.replace(/^https?:\/\/[^/]+/, "<base>"));
console.log("authenticated :", authSeen ? "yes" : "no");
console.log();
console.log("field".padEnd(30) + "documented  ours");
console.log("-".repeat(80));
for (const k of refKeys) {
  const present = k in ours && ours[k] !== undefined;
  console.log(k.padEnd(30) + "yes".padEnd(12) + (present ? redact(k, ours[k]) : "— NOT SENT"));
}
for (const k of extra) {
  console.log(k.padEnd(30) + "NO".padEnd(12) + redact(k, ours[k]) + "   <-- not in collection");
}

console.log();
console.log(`documented fields : ${refKeys.length}`);
console.log(`sent by us        : ${refKeys.length - missing.length}`);
console.log(`not sent          : ${missing.length}${missing.length ? " -> " + missing.join(", ") : ""}`);
console.log(`invented by us    : ${extra.length}${extra.length ? " -> " + extra.join(", ") : ""}`);

if (LIVE) {
  console.log();
  console.log("── SANDBOX RESPONSE ─────────────────────────────────────────");
  console.log("http status   :", seen.status);
  console.log("body          :", (seen.responseBody ?? "").slice(0, 1200));
  console.log("adapter status:", result?.status);
  console.log("adapter msg   :", result?.message);
}

/*
 * Allowed to be absent for a Tier 2 NIN upgrade: `approvalStatus` is set by the provider,
 * `idExpiryDate` is optional for NIN, and `proofOfAddressVerification` is for Tier 3.
 */
const ALLOWED_ABSENT = new Set(["proofOfAddressVerification", "approvalStatus", "idExpiryDate"]);
const unexpectedMissing = missing.filter((k) => !ALLOWED_ABSENT.has(k));

if (extra.length || unexpectedMissing.length) {
  console.log();
  if (unexpectedMissing.length) console.log("MISMATCH — not sent:", unexpectedMissing.join(", "));
  if (extra.length) console.log("MISMATCH — invented:", extra.join(", "));
  process.exit(1);
}

console.log("\nOK — every documented field we send is in the collection, and we invent none.");

if (LIVE) {
  /*
   * 9PSB accepts a valid submission with HTTP 200 and SUCCESS, then reports "Pending" in
   * `upgrade_status` until it is approved. PENDING is a pass; only a provider rejection fails.
   */
  const httpOk = typeof seen.status === "number" && seen.status >= 200 && seen.status < 300;
  const providerAccepted = /"status"\s*:\s*"SUCCESS"/i.test(seen.responseBody ?? "");
  const roundTripOk = httpOk && providerAccepted && result?.status !== "FAILED";

  console.log();
  if (roundTripOk) {
    console.log(
      `ROUND-TRIP OK — provider accepted the submission (HTTP ${seen.status}); ` +
        `adapter reports ${result?.status}.`,
    );
    console.log(
      "PENDING is expected: the upgrade is under review and is promoted by the §9b " +
        "webhook, confirmed against upgrade_status. Tier is NOT granted here.",
    );
  } else {
    console.log(`ROUND-TRIP FAILED — HTTP ${seen.status}, adapter ${result?.status}.`);
    console.log("See the response body above for the field or prerequisite at fault.");
    process.exit(3);
  }
}
