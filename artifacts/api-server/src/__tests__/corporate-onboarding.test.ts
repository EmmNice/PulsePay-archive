/**
 * 9PSB corporate onboarding tests.
 *
 * ## Why the wire format is the thing under test
 *
 * 9PSB's corporate submission is `multipart/form-data` with bracketed array field
 * names — `directors[0].firstName`, `accountSignatories[0].idCardFront`. Those are
 * WIRE field names, not a JSON structure. Sending a nested JSON object, or
 * flattening the indices differently, produces their generic
 * "Validation failed" with no field named, which is exactly the failure mode that
 * made the Tier 2 upgrade unusable before its idType was pinned down.
 *
 * So these tests assert the exact key strings, taken from 9PSB's own Postman
 * collection (`attached_assets/WALLET_AS_A_SERVICE_-_July2027.postman_collection`).
 *
 * ## The documentation inconsistency
 *
 * Their ID-type table lists `CEPARC`; their sample payload uses `CERPAC`. CERPAC
 * (Combined Expatriate Residence Permit and Aliens Card) is the real document, so
 * `CEPARC` is almost certainly a transposition — but a provider contract is not
 * somewhere to guess, so both are accepted and the value is passed through
 * unchanged for 9PSB to validate. This is raised with them in the PR.
 */

import { describe, it, expect, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_BASE_URL ??= "https://psb.example.invalid";
vi.mock("../db", () => ({ db: {}, pool: {} }));

const psb = await import("../psb-waas");

const member = (over: Record<string, unknown> = {}) => ({
  firstName: "Ada",
  lastName: "Okafor",
  address: "1 Marina, Lagos",
  gender: "female",
  dateOfBirth: "1985-04-02",
  email: "ada@example.com",
  phoneNo: "08030000000",
  bankVerificationNumber: "22222222222",
  ...over,
});

const params = (over: Record<string, unknown> = {}) => ({
  taxIDNo: "87365677-0000",
  businessName: "Chisom And Sons Ltd",
  email: "info@chisom.example",
  phoneNo: "08031111111",
  address: "12 Broad Street, Lagos",
  industrialSector: "RETAIL",
  businessType: "LTD",
  contactPersonFirstName: "Chisom",
  contactPersonLastName: "Eze",
  registrationNumber: "RC1234567",
  directors: [member()],
  accountSignatories: [member({ firstName: "Bola", lastName: "Ade" })],
  ...over,
}) as any;

/** FormData keys, in order, for readable assertions. */
function keys(fd: FormData): string[] {
  return [...(fd as any).keys()];
}

describe("the multipart body matches 9PSB's documented field names", () => {
  it("emits the company scalars exactly as named", () => {
    const k = keys(psb.buildCorporateFormData(params()));
    for (const expected of [
      "taxIDNo", "businessName", "email", "phoneNo", "address",
      "industrialSector", "businessType", "contactPersonFirstName",
      "contactPersonLastName", "registrationNumber",
    ]) {
      expect(k, `missing company field ${expected}`).toContain(expected);
    }
  });

  it("uses bracketed indices for directors, because those are wire field names", () => {
    const k = keys(psb.buildCorporateFormData(params()));
    expect(k).toContain("directors[0].firstName");
    expect(k).toContain("directors[0].lastName");
    expect(k).toContain("directors[0].bankVerificationNumber");
    // NOT a nested JSON object.
    expect(k).not.toContain("directors");
    expect(k.some((x) => x === "directors[0]")).toBe(false);
  });

  it("uses bracketed indices for account signatories too", () => {
    const k = keys(psb.buildCorporateFormData(params()));
    expect(k).toContain("accountSignatories[0].firstName");
    expect(k).toContain("accountSignatories[0].bankVerificationNumber");
  });

  it("indexes multiple directors independently", () => {
    const k = keys(psb.buildCorporateFormData(params({
      directors: [member(), member({ firstName: "Ngozi" }), member({ firstName: "Tunde" })],
    })));
    expect(k).toContain("directors[0].firstName");
    expect(k).toContain("directors[1].firstName");
    expect(k).toContain("directors[2].firstName");
    expect(k).not.toContain("directors[3].firstName");
  });

  it("omits empty optional fields rather than sending blanks", () => {
    // 9PSB answers unexpected or empty parameters with a generic error, so sending
    // `webAddress: ""` is worse than not sending it.
    const k = keys(psb.buildCorporateFormData(params({ webAddress: "", postalAddress: undefined })));
    expect(k).not.toContain("webAddress");
    expect(k).not.toContain("postalAddress");
  });

  it("includes an optional scalar when it IS provided", () => {
    const k = keys(psb.buildCorporateFormData(params({ webAddress: "https://chisom.example" })));
    expect(k).toContain("webAddress");
  });

  it("carries the company documents under 9PSB's own key names", () => {
    const k = keys(psb.buildCorporateFormData(params({
      documents: {
        cacCertificate: "BASE64CAC",
        memart: "BASE64MEMART",
        tinCertificate: "BASE64TIN",
        letterOfBoardResolution: "BASE64BOARD",
      },
    })));
    for (const doc of ["cacCertificate", "memart", "tinCertificate", "letterOfBoardResolution"]) {
      expect(k, `missing document ${doc}`).toContain(doc);
    }
  });

  it("carries per-member documents under the indexed prefix", () => {
    const k = keys(psb.buildCorporateFormData(params({
      directors: [member({ passportPhoto: "B64", idCardFront: "B64", idCardBack: "B64" })],
      accountSignatories: [member({ signature: "B64", idCardFront: "B64" })],
    })));
    expect(k).toContain("directors[0].passportPhoto");
    expect(k).toContain("directors[0].idCardFront");
    expect(k).toContain("directors[0].idCardBack");
    expect(k).toContain("accountSignatories[0].signature");
  });

  it("accepts a Buffer as well as base64 text for a file field", () => {
    // Documents arrive either way depending on whether they came from an upload or
    // a stored base64 blob.
    const fd = psb.buildCorporateFormData(params({
      documents: { cacCertificate: Buffer.from("pretend-pdf") },
    }));
    expect(keys(fd)).toContain("cacCertificate");
  });

  it("sets no Content-Type itself, so the boundary is generated", () => {
    // Setting it manually omits the boundary and the provider cannot parse the body
    // — the same trap already documented on walletUpgradeFileUploadRaw.
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "psb-waas.ts"), "utf8");
    const submit = src.slice(src.indexOf("export async function corporateSubmitRaw"));
    expect(submit.slice(0, 500)).not.toMatch(/"Content-Type"/);
  });
});

describe("ID types", () => {
  it("accepts both spellings of the residence-permit card", () => {
    // Their table says CEPARC, their sample payload says CERPAC. We do not pick a
    // winner on a provider contract.
    expect(psb.CORPORATE_ID_TYPES).toContain("CERPAC");
    expect(psb.CORPORATE_ID_TYPES).toContain("CEPARC");
  });

  it("lists the documented identity documents", () => {
    for (const t of ["NIN", "DRIVERS_LICENSE", "VOTERS_CARD", "INTERNATIONAL_PASSPORT"]) {
      expect(psb.CORPORATE_ID_TYPES).toContain(t);
    }
  });

  it("passes an identificationType through untouched", () => {
    const fd = psb.buildCorporateFormData(params({
      directors: [member({ identificationType: "CERPAC" })],
    }));
    expect((fd as any).get("directors[0].identificationType")).toBe("CERPAC");
  });
});

describe("the operations used are the documented ones", () => {
  it("submits to /api/v1/corporates/submit", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "psb-waas.ts"), "utf8");
    expect(src).toContain("/api/v1/corporates/submit");
    expect(src).toContain("/api/v1/corporates/update");
    expect(src).toContain("/api/v1/corporates/status?tin=");
  });

  it("keys status lookups on the TIN, which is why the TIN is mandatory", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    // Submission is refused without a TIN, because otherwise there is no way to
    // ever ask 9PSB what happened to it.
    expect(routes).toContain("TIN_REQUIRED");
  });

  it("does not invent any other corporate endpoint", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "psb-waas.ts"), "utf8");
    const corporatePaths = [...src.matchAll(/\/api\/v1\/corporates\/[a-z?=<>{}\w-]*/g)].map((m) => m[0]);
    for (const p of corporatePaths) {
      expect(
        p.startsWith("/api/v1/corporates/submit") ||
        p.startsWith("/api/v1/corporates/update") ||
        p.startsWith("/api/v1/corporates/status"),
        `undocumented corporate path: ${p}`,
      ).toBe(true);
    }
  });
});

describe("status parsing", () => {
  it("surfaces declinedItems rather than swallowing them", async () => {
    // declinedItems is the only thing that tells an operator WHICH document was
    // refused. A generic "declined" is unactionable.
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "psb-waas.ts"), "utf8");
    expect(src).toMatch(/declinedItems/);
    const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    expect(routes).toMatch(/declinedItems/);
  });
});

describe("provider submission is a separate, explicit step", () => {
  it("refuses to submit an application that has not been approved internally", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    expect(routes).toContain("NOT_APPROVED");
  });

  it("is not fired implicitly by approval", async () => {
    /*
     * Deliberate. 9PSB's corporate submission is a large multipart payload and an
     * incomplete bundle returns a generic validation failure. Firing it from the
     * approval would mean an admin approves a business, sees success, and only
     * discovers days later that the provider never accepted it.
     */
    const fs = await import("fs");
    const path = await import("path");
    const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    const decide = routes.slice(
      routes.indexOf('/api/admin/business/verifications/:id/decide'),
      routes.indexOf('/api/admin/business/verifications/:id/submit-to-provider'),
    );
    expect(decide).not.toContain("corporateSubmitRaw");
  });

  it("records the provider's answer verbatim rather than an interpretation", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    expect(routes).toMatch(/providerStatus: psbRes\.ok/);
    expect(routes).toContain("provider: payload");
  });
});
