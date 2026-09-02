/**
 * A director's BVN is as sensitive as the account holder's.
 *
 * ## The finding
 *
 * `business_verifications.directors` carried the comment "JSON array of
 * directors: name, BVN reference, role. **Never raw BVNs.**" Nothing enforced it.
 * The submit route did:
 *
 *     directors: directors ? JSON.stringify(directors) : null
 *
 * so a client posting `[{ firstName, bankVerificationNumber: "22222222222" }]`
 * wrote **plaintext BVNs into a text column**. The admin queue then did
 * `JSON.parse(r.directors)` and returned them wholesale to the browser.
 *
 * Meanwhile the account holder's own BVN goes through `encryptPii` (AES-256-GCM,
 * fresh IV per value) into `users.bvn_encrypted`, is decrypted only at the moment
 * of use, and is stripped from every response by `safeUser` — there is a test
 * that exists purely to assert that stripping.
 *
 * So directors were protected *less* than customers, and a director never signed
 * up here: they have no relationship with us through which to consent. That
 * asymmetry is the bug these tests close.
 *
 * ## The second finding, which only showed up in the types
 *
 * `appendMember` in psb-waas.ts emits a form field for EVERY own key of the
 * member object (`directors[N].<key>`). Spreading our internal shape into 9PSB's
 * `CorporateMember` therefore put `bvnMasked` on the wire. The mapper is explicit
 * for that reason, and the last test in this file pins the exact key set.
 */
import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
// A real 64-hex key, so encryptPii exercises the production path rather than the
// development fallback (which logs loudly and would muddy these assertions).
process.env.KYC_ENCRYPTION_KEY ??= "a".repeat(64);

const {
  validateDirectors,
  serialiseDirectors,
  maskStoredDirectors,
  decryptDirectorBvns,
  normaliseDirectorDob,
} = await import("../business/directors");

const BVN = "22222222222";

/** A complete director — every field 9PSB marks mandatory on CorporateMember. */
const director = (over: Record<string, unknown> = {}) => ({
  firstName: "Ada",
  lastName: "Okafor",
  address: "12 Marina Road, Lagos Island",
  gender: "female",
  dateOfBirth: "1985-04-12",
  email: "ada@indaboski.ng",
  phoneNo: "08031234567",
  bankVerificationNumber: BVN,
  role: "Managing Director",
  ...over,
});

describe("a BVN never reaches the database in clear", () => {
  it("does not appear anywhere in the serialised column", () => {
    const column = serialiseDirectors([director()]);
    /*
     * The assertion that actually matters. Not "is there a bvnEncrypted field"
     * — the question is whether the digits are recoverable by reading the row,
     * which is what a database dump, a log line or a backup would expose.
     */
    expect(column).not.toContain(BVN);
    // And no plaintext field name survives either, so nothing downstream can
     // read `row.bvn` and get lucky.
    const parsed = JSON.parse(column);
    expect(parsed[0]).not.toHaveProperty("bvn");
    expect(parsed[0]).not.toHaveProperty("bankVerificationNumber");
  });

  it("stores AES-256-GCM ciphertext in the documented format", () => {
    const parsed = JSON.parse(serialiseDirectors([director()]));
    // iv:authTag:ciphertext — the same shape encryptPii produces for users.bvn_encrypted.
    expect(parsed[0].bvnEncrypted).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
  });

  it("uses a fresh IV per director, so two identical BVNs do not look identical", () => {
    /*
     * If the IV were reused, two directors sharing a BVN would produce byte
     * identical ciphertext — which leaks the fact that they match without
     * decrypting anything. (Validation rejects duplicates, so this is reached via
     * two separate applications, which is a real case.)
     */
    const a = JSON.parse(serialiseDirectors([director()]))[0].bvnEncrypted;
    const b = JSON.parse(serialiseDirectors([director()]))[0].bvnEncrypted;
    expect(a).not.toBe(b);
  });

  it("keeps only the last four digits in clear", () => {
    const parsed = JSON.parse(serialiseDirectors([director()]))[0];
    expect(parsed.bvnLast4).toBe("2222");
    expect(parsed.bvnLast4).toHaveLength(4);
  });

  it("strips separators before encrypting, so the stored value is 11 digits", () => {
    const column = serialiseDirectors([director({ bankVerificationNumber: "222-2222-2222" })]);
    const back = decryptDirectorBvns(column);
    expect(back[0].bankVerificationNumber).toBe(BVN);
  });
});

describe("nothing that leaves the server carries a BVN", () => {
  it("masks on read, exposing neither ciphertext nor digits", () => {
    const column = serialiseDirectors([director()]);
    const masked = maskStoredDirectors(column);

    expect(masked[0].bvnMasked).toBe("•••••••2222");
    expect(masked[0]).not.toHaveProperty("bvnEncrypted");
    expect(masked[0]).not.toHaveProperty("bvn");
    expect(masked[0]).not.toHaveProperty("bankVerificationNumber");
    // The whole serialised response, not just the field — catches a nested leak.
    expect(JSON.stringify(masked)).not.toContain(BVN);
    expect(JSON.stringify(masked)).not.toContain(JSON.parse(column)[0].bvnEncrypted);
  });

  it("masks a LEGACY plaintext row instead of leaking or crashing on it", () => {
    /*
     * This table predates the encryption, so a row written by the old route holds
     * `bvn` in clear. It still needs a migration, but the read path must stop
     * serving it in the meantime — masking here is what makes that true without
     * waiting for the backfill.
     */
    const legacy = JSON.stringify([{ firstName: "Old", lastName: "Row", bvn: BVN }]);
    const masked = maskStoredDirectors(legacy);
    expect(masked[0].bvnMasked).toBe("•••••••2222");
    expect(JSON.stringify(masked)).not.toContain(BVN);
  });

  it("returns an empty list rather than throwing on a malformed column", () => {
    // An admin queue that 500s because one row is odd is worse than one that
    // shows the row without a BVN.
    for (const bad of [null, undefined, "", "not json", "{}", '"a string"', "[1,2,3]"]) {
      expect(() => maskStoredDirectors(bad as any)).not.toThrow();
    }
    expect(maskStoredDirectors("not json")).toEqual([]);
    expect(maskStoredDirectors("{}")).toEqual([]);
  });
});

describe("decrypting at the provider boundary", () => {
  it("round-trips the BVN", () => {
    const column = serialiseDirectors([director(), director({ bankVerificationNumber: "33333333333", email: "b@c.ng" })]);
    const wire = decryptDirectorBvns(column);
    expect(wire.map((d) => d.bankVerificationNumber)).toEqual([BVN, "33333333333"]);
  });

  it("sends ONLY the keys 9PSB document", () => {
    /*
     * `appendMember` emits `directors[N].<key>` for every own key, so an extra
     * property is an extra field in the multipart body. Spreading our internal
     * shape sent `bvnMasked` and `role`. This pins the exact set.
     */
    const wire = decryptDirectorBvns(serialiseDirectors([director()]));
    expect(Object.keys(wire[0]).sort()).toEqual(
      [
        "address",
        "bankVerificationNumber",
        "dateOfBirth",
        "email",
        "firstName",
        "gender",
        "lastName",
        "phoneNo",
      ].sort(),
    );
    // Specifically not these.
    expect(wire[0]).not.toHaveProperty("bvnMasked");
    expect(wire[0]).not.toHaveProperty("bvnEncrypted");
    expect(wire[0]).not.toHaveProperty("bvnLast4");
    expect(wire[0]).not.toHaveProperty("role");
    expect(wire[0]).not.toHaveProperty("pep");
  });

  it("keeps an undecryptable director in the list with an empty BVN", () => {
    /*
     * Dropping the director would silently change the composition of the board
     * being submitted — 9PSB would validate a different company than the one
     * compliance approved. An empty mandatory field is detectable, and the route
     * checks for it and refuses; a missing director is not.
     */
    const column = JSON.stringify([
      { firstName: "Ada", lastName: "Okafor", bvnEncrypted: "deadbeef:notvalid:atall" },
      { firstName: "Bola", lastName: "Ade", bvnEncrypted: JSON.parse(serialiseDirectors([director()]))[0].bvnEncrypted },
    ]);
    const wire = decryptDirectorBvns(column);
    expect(wire).toHaveLength(2);
    expect(wire[0].bankVerificationNumber).toBe("");
    expect(wire[1].bankVerificationNumber).toBe(BVN);
  });
});

describe("validation catches what 9PSB would reject without saying why", () => {
  it("accepts a complete director", () => {
    expect(validateDirectors([director()]).ok).toBe(true);
  });

  it("requires at least one director", () => {
    for (const empty of [[], null, undefined, "nope", {}]) {
      const r = validateDirectors(empty as any);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("DIRECTORS_REQUIRED");
    }
  });

  it.each([
    ["firstName", { firstName: "" }, "DIRECTOR_FIRST_NAME"],
    ["lastName", { lastName: "  " }, "DIRECTOR_LAST_NAME"],
    ["address", { address: "" }, "DIRECTOR_ADDRESS"],
    ["gender", { gender: "other" }, "DIRECTOR_GENDER"],
    ["email", { email: "not-an-email" }, "DIRECTOR_EMAIL"],
    ["phone", { phoneNo: "0803123" }, "DIRECTOR_PHONE"],
    ["bvn", { bankVerificationNumber: "1234" }, "DIRECTOR_BVN"],
  ])("rejects a missing or invalid %s", (_label, over, code) => {
    const r = validateDirectors([director(over)]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe(code);
  });

  it("names WHICH director is wrong", () => {
    // A customer filling in three directors cannot act on "a director is missing
    // a field".
    const r = validateDirectors([director(), director({ email: "bad", bankVerificationNumber: "44444444444" })]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("Director 2");
  });

  it("rejects two directors sharing a BVN", () => {
    // A BVN identifies one human. Almost always a copy-paste while filling in the
    // second director — and 9PSB would reject the whole bundle without saying
    // which two collided.
    const r = validateDirectors([director(), director({ email: "other@x.ng" })]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("DIRECTOR_BVN_DUPLICATE");
  });

  it("caps the list", () => {
    const many = Array.from({ length: 21 }, (_, i) =>
      director({ bankVerificationNumber: String(10000000000 + i), email: `d${i}@x.ng` }),
    );
    const r = validateDirectors(many);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("TOO_MANY_DIRECTORS");
  });
});

describe("a date of birth is PARSED, not pattern-matched", () => {
  it("accepts a real date", () => {
    expect(normaliseDirectorDob("1985-04-12")).toBe("1985-04-12");
    // Slashes are what the shared date input produces.
    expect(normaliseDirectorDob("1985/04/12")).toBe("1985-04-12");
  });

  it("rejects a string that only LOOKS like a date", () => {
    /*
     * The reason this function parses instead of testing a shape: every value
     * below satisfies /^\d{4}-\d{2}-\d{2}$/.
     */
    expect(normaliseDirectorDob("9999-99-99")).toBeNull();
    expect(normaliseDirectorDob("1985-13-01")).toBeNull();
    // 31 February silently rolls over to 2/3 March with a naive Date parse.
    expect(normaliseDirectorDob("2000-02-31")).toBeNull();
  });

  it("rejects ages that are certainly typos", () => {
    const year = new Date().getFullYear();
    // A director born last year, and one born before photography.
    expect(normaliseDirectorDob(`${year - 5}-01-01`)).toBeNull();
    expect(normaliseDirectorDob(`${year - 150}-01-01`)).toBeNull();
    expect(normaliseDirectorDob(`${year - 40}-01-01`)).not.toBeNull();
  });

  it("rejects junk", () => {
    for (const bad of ["", "  ", "yesterday", "12/04/1985", null, undefined, 19850412]) {
      expect(normaliseDirectorDob(bad as any)).toBeNull();
    }
  });
});


/**
 * The module above is only useful if the routes actually go through it.
 *
 * These are source assertions because the property is "this code path does not
 * exist anywhere", and the honest way to check that is to look. The original bug
 * was one `JSON.stringify` and one `JSON.parse` — both trivially reintroduced by
 * someone adding a field and reaching for the obvious idiom.
 */
describe("the KYB routes cannot regress to the plaintext path", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");

  const source = fs
    .readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

  it("serialises directors only through serialiseDirectors", () => {
    // The exact expression that stored plaintext BVNs.
    expect(source).not.toMatch(/JSON\.stringify\(\s*directors\s*\)/);
    expect(source).toMatch(/directors:\s*serialiseDirectors\(/);
  });

  it("never parses the directors column raw on a read path", () => {
    /*
     * `JSON.parse(r.directors)` in the admin queue is what shipped every
     * director's BVN to the browser. Reads go through maskStoredDirectors, and
     * the one decrypt is isolated in decryptDirectorBvns.
     */
    expect(source).not.toMatch(/JSON\.parse\(\s*r\.directors/);
    expect(source).not.toMatch(/JSON\.parse\(\s*application\.directors/);
    expect(source).toMatch(/maskStoredDirectors\(/);
  });

  it("decrypts in exactly one place", () => {
    // If this count ever exceeds one, plaintext BVNs have a second exit route
    // that nobody reviewed.
    const uses = source.match(/decryptDirectorBvns\(/g) ?? [];
    expect(uses).toHaveLength(1);
  });

  it("requires a TIN at submission rather than at the provider boundary", () => {
    /*
     * TIN was optional here and mandatory downstream, so an application could be
     * approved, grant business limits, and then dead-end at both the 9PSB
     * corporate submission and QR merchant registration.
     */
    expect(source).not.toMatch(/tin:\s*tin\?\.trim\(\)\s*\|\|\s*null/);
    expect(source).toMatch(/code:\s*"TIN_REQUIRED"/);
  });

  it("no longer defaults 9PSB's mandatory fields to empty strings from the admin body", () => {
    /*
     * `req.body?.email ?? ""` and friends sent empty strings for fields 9PSB mark
     * mandatory, and their rejection names no field. The application record is
     * now the source and the admin body only an override.
     */
    expect(source).not.toMatch(/email:\s*req\.body\?\.email\s*\?\?\s*""/);
    expect(source).not.toMatch(/industrialSector:\s*req\.body\?\.industrialSector\s*\?\?\s*""/);
    expect(source).toMatch(/req\.body\?\.email\s*\?\?\s*application\.businessEmail/);
    expect(source).toMatch(/req\.body\?\.industrialSector\s*\?\?\s*application\.industrialSector/);
  });

  it("stores an uploaded business document before recording it on the application", () => {
    /*
     * Same ordering as the KYC address upload. A row claiming a document exists
     * when storage failed puts an application into the review queue with missing
     * evidence, which an admin can only resolve by rejecting a blameless customer.
     */
    const upload = source.slice(
      source.indexOf('"/api/business/verification/documents"'),
      source.indexOf('"/api/admin/business/verifications"'),
    );
    expect(upload).toContain("StorageService.putKycDocument");
    // Whitespace-insensitive: the ordering is the property, not the formatting.
    const flat = upload.replace(/\s+/g, " ");
    expect(flat.indexOf("StorageService.putKycDocument")).toBeLessThan(
      flat.indexOf(".update(businessVerifications)"),
    );
    // Storage failure must leave the application untouched and say so.
    expect(upload).toMatch(/res\.status\(503\)/);
  });

  it("never returns a storage key to the client", () => {
    /*
     * `IStorageProvider` has no presigned-URL operation precisely so that reads go
     * through a route where ownership is checked. Handing the client a key invites
     * a future endpoint that accepts one.
     */
    const upload = source.slice(
      source.indexOf('"/api/business/verification/documents"'),
      source.indexOf('"/api/admin/business/verifications"'),
    );
    const response = upload.slice(upload.indexOf("res.status(201)"));
    expect(response).not.toMatch(/\bkey\b/);
  });
});


/**
 * The five new columns must exist in BOTH the migration and the Drizzle schema.
 *
 * Nothing connects them. Deploys do not run `drizzle-kit push`, so a column added
 * to `schema.ts` and forgotten in `migrate_business_kyb.ts` compiles, passes every
 * test that does not touch a real database, and then fails in production as
 * `column "business_email" does not exist` from inside the submit route — where the
 * customer sees only "could not submit".
 */
describe("the business KYB migration matches the schema", () => {
  it("adds every column the schema declares", async () => {
    const { businessKybCommands } = await import("../migrate_business_kyb");
    const { getTableColumns } = await import("drizzle-orm");
    const schema = await import("@workspace/db");

    const ddl = businessKybCommands().join("\n");
    const declared = Object.values(getTableColumns(schema.businessVerifications)).map(
      (c: any) => c.name as string,
    );

    // The five this migration is responsible for. The rest of the table predates it.
    for (const column of [
      "business_email",
      "business_phone",
      "industrial_sector",
      "contact_person_first_name",
      "contact_person_last_name",
    ]) {
      expect(declared).toContain(column);
      expect(ddl).toContain(column);
    }
  });

  it("is idempotent — it runs on every boot", async () => {
    /*
     * These execute on each start, not once. A bare ADD COLUMN would throw on the
     * second deploy, and because the migration is wrapped in a non-fatal try/catch
     * it would fail quietly and leave the later statements in the same list
     * unapplied — so some columns would exist and some would not.
     */
    const { businessKybCommands } = await import("../migrate_business_kyb");
    for (const stmt of businessKybCommands()) {
      expect(stmt).toMatch(/ADD COLUMN IF NOT EXISTS/i);
    }
  });

  it("keeps them nullable, so the constraint lives where a customer can be told", async () => {
    /*
     * A NOT NULL here would reject the write with a Postgres error. The requirement
     * belongs at the route, which can say WHICH field is missing — and the table
     * predates these columns, so an existing row could not satisfy it anyway.
     */
    const { businessKybCommands } = await import("../migrate_business_kyb");
    for (const stmt of businessKybCommands()) {
      expect(stmt).not.toMatch(/NOT NULL/i);
    }
  });
});
