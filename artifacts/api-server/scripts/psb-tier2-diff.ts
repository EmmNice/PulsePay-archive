/**
 * 9PSB Tier 2 upgrade — field-by-field diff, and a real sandbox round-trip.
 *
 * `docs/9psb-waas.postman.json` (the provider's published collection) is the
 * authoritative reference. This script does NOT read our source and infer a
 * payload: it runs the real `PsbAdapter.upgradeWalletTier` and intercepts the
 * actual HTTP request at the `fetch` boundary, so what gets compared is the true
 * wire body. Reading code and assuming what it sends is exactly how the
 * `channelType` claim ended up wrong.
 *
 * Two modes:
 *
 *   DRY (default) — stubs fetch, prints the field-by-field table, exits non-zero
 *   on any missing or invented field. Needs no credentials.
 *
 *     pnpm tsx scripts/psb-tier2-diff.ts
 *
 *   LIVE — sends the request to the real sandbox. Requires PSB_BASE_URL,
 *   PSB_WAAS_USERNAME, PSB_WAAS_PASSWORD, PSB_WAAS_CLIENT_ID, PSB_WAAS_CLIENT_SECRET,
 *   and a real provisioned sandbox account number + BVN. Captures the exact HTTP
 *   status and response body. PII and secrets are redacted in all output.
 *
 *     PSB_LIVE=1 PSB_TEST_ACCOUNT_NUMBER=... PSB_TEST_BVN=... \
 *       pnpm tsx scripts/psb-tier2-diff.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const LIVE = process.env.PSB_LIVE === "1";

// ── The authoritative body, from the provider's own collection ───────────────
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

// ── Credentials ──────────────────────────────────────────────────────────────
/*
 * In DRY mode fetch never leaves the process, so placeholders are enough to get
 * past the `psbWaasEnabled` gate — which is computed at module load, hence set
 * BEFORE the dynamic import below.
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

// ── Intercept (or observe) the outbound request ───────────────────────────────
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
 * A real, decodable JPEG — loaded from a fixture, not inlined.
 *
 * 9PSB DECODES these images server-side. A hand-assembled base64 "JPEG" was
 * rejected with `responseCode 96` and `"Error Occurred. Bogus Huffman table
 * definition"` — a libjpeg error, not a contract error. That is a useful fact in
 * itself (it confirms the images must be genuine JPEGs, which is what the camera
 * and canvas paths in both clients produce), but as a fixture it was useless: it
 * made every run fail for a reason unrelated to the field mapping under test.
 *
 * Kept in a file because a base64 blob pasted into source cannot be eyeballed for
 * validity. `scripts/fixtures/sample-document.jpg.base64` decodes to a 772-byte
 * 96x96 JPEG with correct SOI/EOI markers, verified through a real decoder.
 */
const TINY_JPEG = readFileSync(
  join(ROOT, "scripts", "fixtures", "sample-document.jpg.base64"),
  "utf8",
).trim();

// ── Run the real adapter ─────────────────────────────────────────────────────
const { PsbAdapter } = await import("../src/payment/adapters/PsbAdapter.js");
const adapter: any = new (PsbAdapter as any)();

/*
 * A complete, valid Tier 2 bundle — the same fields the web and mobile clients now
 * collect. In LIVE mode the account number and BVN must be a real provisioned
 * sandbox wallet, or 9PSB will reject on the prerequisite rather than the payload,
 * which would tell us nothing about the field mapping.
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

// ── Diff ─────────────────────────────────────────────────────────────────────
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
 * Legitimately absent for a tier 2 NIN upgrade: the collection itself sends
 * `"nin": ""`; `approvalStatus` is provider-side; `idExpiryDate` is documented
 * "Optional for NIN"; `proofOfAddressVerification` belongs to tier 3.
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
   * A successful ROUND-TRIP is not the same as a completed upgrade, and conflating
   * the two is the bug this script helped find.
   *
   * 9PSB accepts a valid submission with HTTP 200 + top-level SUCCESS and puts the
   * upgrade under review; `upgrade_status` then reports "Pending" until a human or
   * batch approves it. So PENDING from the adapter is the CORRECT outcome here and
   * must count as a pass. Only a provider-side rejection is a failure.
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
