import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "a".repeat(64);

const {
  validateDirectors,
  serialiseDirectors,
  maskStoredDirectors,
  decryptDirectorBvns,
  normaliseDirectorDob,
} = await import("../business/directors");

const BVN = "22222222222";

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
    expect(column).not.toContain(BVN);
    const parsed = JSON.parse(column);
    expect(parsed[0]).not.toHaveProperty("bvn");
    expect(parsed[0]).not.toHaveProperty("bankVerificationNumber");
  });

  it("stores AES-256-GCM ciphertext in the documented format", () => {
    const parsed = JSON.parse(serialiseDirectors([director()]));
    expect(parsed[0].bvnEncrypted).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
  });

  it("uses a fresh IV per director, so two identical BVNs do not look identical", () => {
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
    expect(JSON.stringify(masked)).not.toContain(BVN);
    expect(JSON.stringify(masked)).not.toContain(JSON.parse(column)[0].bvnEncrypted);
  });

  it("masks a LEGACY plaintext row instead of leaking or crashing on it", () => {
    const legacy = JSON.stringify([{ firstName: "Old", lastName: "Row", bvn: BVN }]);
    const masked = maskStoredDirectors(legacy);
    expect(masked[0].bvnMasked).toBe("•••••••2222");
    expect(JSON.stringify(masked)).not.toContain(BVN);
  });

  it("returns an empty list rather than throwing on a malformed column", () => {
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
    expect(wire[0]).not.toHaveProperty("bvnMasked");
    expect(wire[0]).not.toHaveProperty("bvnEncrypted");
    expect(wire[0]).not.toHaveProperty("bvnLast4");
    expect(wire[0]).not.toHaveProperty("role");
    expect(wire[0]).not.toHaveProperty("pep");
  });

  it("keeps an undecryptable director in the list with an empty BVN", () => {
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
    const r = validateDirectors([director(), director({ email: "bad", bankVerificationNumber: "44444444444" })]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("Director 2");
  });

  it("rejects two directors sharing a BVN", () => {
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
    expect(normaliseDirectorDob("1985/04/12")).toBe("1985-04-12");
  });

  it("rejects a string that only LOOKS like a date", () => {
    expect(normaliseDirectorDob("9999-99-99")).toBeNull();
    expect(normaliseDirectorDob("1985-13-01")).toBeNull();
    expect(normaliseDirectorDob("2000-02-31")).toBeNull();
  });

  it("rejects ages that are certainly typos", () => {
    const year = new Date().getFullYear();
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

describe("the KYB routes cannot regress to the plaintext path", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");

  const source = fs
    .readFileSync(path.resolve(__dirname, "../routes/routes.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

  it("serialises directors only through serialiseDirectors", () => {
    expect(source).not.toMatch(/JSON\.stringify\(\s*directors\s*\)/);
    expect(source).toMatch(/directors:\s*serialiseDirectors\(/);
  });

  it("never parses the directors column raw on a read path", () => {
    expect(source).not.toMatch(/JSON\.parse\(\s*r\.directors/);
    expect(source).not.toMatch(/JSON\.parse\(\s*application\.directors/);
    expect(source).toMatch(/maskStoredDirectors\(/);
  });

  it("decrypts in exactly one place", () => {
    const uses = source.match(/decryptDirectorBvns\(/g) ?? [];
    expect(uses).toHaveLength(1);
  });

  it("requires a TIN at submission rather than at the provider boundary", () => {
    expect(source).not.toMatch(/tin:\s*tin\?\.trim\(\)\s*\|\|\s*null/);
    expect(source).toMatch(/code:\s*"TIN_REQUIRED"/);
  });

  it("no longer defaults 9PSB's mandatory fields to empty strings from the admin body", () => {
    expect(source).not.toMatch(/email:\s*req\.body\?\.email\s*\?\?\s*""/);
    expect(source).not.toMatch(/industrialSector:\s*req\.body\?\.industrialSector\s*\?\?\s*""/);
    expect(source).toMatch(/req\.body\?\.email\s*\?\?\s*application\.businessEmail/);
    expect(source).toMatch(/req\.body\?\.industrialSector\s*\?\?\s*application\.industrialSector/);
  });

  it("stores an uploaded business document before recording it on the application", () => {
    const upload = source.slice(
      source.indexOf('"/api/business/verification/documents"'),
      source.indexOf('"/api/admin/business/verifications"'),
    );
    expect(upload).toContain("StorageService.putKycDocument");
    const flat = upload.replace(/\s+/g, " ");
    expect(flat.indexOf("StorageService.putKycDocument")).toBeLessThan(
      flat.indexOf(".update(businessVerifications)"),
    );
    expect(upload).toMatch(/res\.status\(503\)/);
  });

  it("never returns a storage key to the client", () => {
    const upload = source.slice(
      source.indexOf('"/api/business/verification/documents"'),
      source.indexOf('"/api/admin/business/verifications"'),
    );
    const response = upload.slice(upload.indexOf("res.status(201)"));
    expect(response).not.toMatch(/\bkey\b/);
  });
});

describe("the business KYB migration matches the schema", () => {
  it("adds every column the schema declares", async () => {
    const { businessKybCommands } = await import("../migrate_business_kyb");
    const { getTableColumns } = await import("drizzle-orm");
    const schema = await import("@workspace/db");

    const ddl = businessKybCommands().join("\n");
    const declared = Object.values(getTableColumns(schema.businessVerifications)).map(
      (c: any) => c.name as string,
    );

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
    const { businessKybCommands } = await import("../migrate_business_kyb");
    for (const stmt of businessKybCommands()) {
      expect(stmt).toMatch(/ADD COLUMN IF NOT EXISTS/i);
    }
  });

  it("keeps them nullable, so the constraint lives where a customer can be told", async () => {
    const { businessKybCommands } = await import("../migrate_business_kyb");
    for (const stmt of businessKybCommands()) {
      expect(stmt).not.toMatch(/NOT NULL/i);
    }
  });
});
