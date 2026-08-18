import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { canRequestLive } from "./liveReadiness.js";
import { newPublicId } from "../db/ids.js";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";

let database: TestDatabase;
let business: number;

const ALL_DOCUMENT_TYPES = [
  "cac_certificate_of_incorporation",
  "cac_status_report",
  "memart",
  "tin_certificate",
  "pep_declaration",
] as const;

async function addDocument(
  documentType: string,
  options: {
    status?: "pending" | "approved" | "rejected";
    directorId?: number;
    issuedOn?: string;
    rejectionReason?: string;
  } = {},
): Promise<void> {
  await database.query(
    `INSERT INTO collect.business_documents
       (public_id, business_id, document_type, director_id, storage_key, file_sha256,
        mime_type, byte_size, document_issued_on, review_status, rejection_reason)
     VALUES ($1, $2, $3::collect.kyb_document_type, $4, 'k', $5, 'application/pdf', 100,
             $6, $7::collect.review_status, $8)`,
    [
      newPublicId("document"),
      business,
      documentType,
      options.directorId ?? null,
      Math.random().toString(16).slice(2).padEnd(64, "0").slice(0, 64),
      options.issuedOn ?? null,
      options.status ?? "approved",
      options.rejectionReason ?? null,
    ],
  );
}

async function addDirector(options: {
  bvn?: boolean;
  nin?: boolean;
  isPep?: boolean | null;
  name?: string;
}): Promise<number> {
  const rows = await database.query<{ id: number }>(
    `INSERT INTO collect.business_directors
       (public_id, business_id, first_name, last_name, date_of_birth,
        bvn_enc, bvn_last4, bvn_verified_at, nin_enc, nin_last4, nin_verified_at, is_pep)
     VALUES ($1, $2, $3, 'Director', '1985-01-01',
             $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      newPublicId("director"),
      business,
      options.name ?? "Ada",
      options.bvn ? Buffer.from("ciphertext") : null,
      options.bvn ? "6789" : null,
      options.bvn ? new Date().toISOString() : null,
      options.nin ? Buffer.from("ciphertext") : null,
      options.nin ? "4321" : null,
      options.nin ? new Date().toISOString() : null,
      options.isPep === undefined ? false : options.isPep,
    ],
  );
  return rows[0]!.id;
}

/** Every requirement satisfied, as a starting point for subtractive tests. */
async function makeFullyCompliant(): Promise<number> {
  for (const documentType of ALL_DOCUMENT_TYPES) await addDocument(documentType);
  await addDocument("proof_of_business_address", {
    issuedOn: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  });
  const directorId = await addDirector({ bvn: true, nin: true, isPep: false });
  await addDocument("director_id", { directorId });
  return directorId;
}

beforeAll(async () => {
  database = await createTestDatabase();
}, 60_000);

beforeEach(async () => {
  business = await seedBusiness(database);
});

afterAll(async () => {
  await database?.close();
});

describe("a business with nothing submitted", () => {
  it("is not ready and lists every requirement", async () => {
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.ready).toBe(false);
    expect(readiness.satisfiedRequirements).toBe(0);
    expect(readiness.totalRequirements).toBe(9);
  });

  it("reports the missing directors once, not once per director requirement", async () => {
    // Three requirements are per-director. Reporting each as failed would produce
    // a wall of identical complaints instead of the one actionable instruction.
    const readiness = await canRequestLive(database.collect, business);
    const directorEntries = readiness.unmet.filter((u) => u.reason === "no_directors");
    expect(directorEntries).toHaveLength(1);
    expect(directorEntries[0]!.detail).toMatch(/at least one active director/i);
  });

  it("returns names a merchant can act on, not just codes", async () => {
    const readiness = await canRequestLive(database.collect, business);
    for (const entry of readiness.unmet) {
      expect(entry.displayName.length).toBeGreaterThan(3);
    }
  });
});

describe("a fully compliant business", () => {
  it("is ready", async () => {
    await makeFullyCompliant();
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.unmet).toEqual([]);
    expect(readiness.ready).toBe(true);
    expect(readiness.satisfiedRequirements).toBe(readiness.totalRequirements);
  });
});

describe("document review state", () => {
  it("does not accept a document that is still pending", async () => {
    await makeFullyCompliant();
    await database.query(
      `UPDATE collect.business_documents SET review_status = 'pending'
        WHERE business_id = $1 AND document_type = 'memart'`,
      [business],
    );
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.ready).toBe(false);
    expect(readiness.unmet.find((u) => u.code === "memart")?.reason).toBe("pending_review");
  });

  it("surfaces the rejection reason so the merchant knows what to fix", async () => {
    await makeFullyCompliant();
    await database.query(
      `UPDATE collect.business_documents
          SET review_status = 'rejected', rejection_reason = 'Scan is illegible'
        WHERE business_id = $1 AND document_type = 'tin_certificate'`,
      [business],
    );
    const readiness = await canRequestLive(database.collect, business);
    const entry = readiness.unmet.find((u) => u.code === "tin_certificate");
    expect(entry?.reason).toBe("rejected");
    expect(entry?.detail).toBe("Scan is illegible");
  });

  it("prefers a rejection over a pending upload, since it needs action", async () => {
    await makeFullyCompliant();
    await database.query(
      `UPDATE collect.business_documents SET review_status = 'rejected',
              rejection_reason = 'Wrong document'
        WHERE business_id = $1 AND document_type = 'memart'`,
      [business],
    );
    await addDocument("memart", { status: "pending" });
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.unmet.find((u) => u.code === "memart")?.reason).toBe("rejected");
  });

  it("accepts an approved document even when an earlier one was rejected", async () => {
    await makeFullyCompliant();
    await addDocument("memart", { status: "rejected", rejectionReason: "old attempt" });
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.unmet.find((u) => u.code === "memart")).toBeUndefined();
  });
});

describe("the utility bill age rule", () => {
  it("rejects proof of address older than the configured limit", async () => {
    // Ninety days, and the number lives in kyb_requirements rather than in code.
    for (const documentType of ALL_DOCUMENT_TYPES) await addDocument(documentType);
    const directorId = await addDirector({ bvn: true, nin: true, isPep: false });
    await addDocument("director_id", { directorId });
    await addDocument("proof_of_business_address", {
      issuedOn: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    });

    const readiness = await canRequestLive(database.collect, business);
    const entry = readiness.unmet.find((u) => u.code === "proof_of_address");
    expect(entry?.reason).toBe("expired");
    expect(entry?.detail).toMatch(/90 days/);
  });

  it("accepts one issued inside the window", async () => {
    await makeFullyCompliant();
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.unmet.find((u) => u.code === "proof_of_address")).toBeUndefined();
  });

  it("evaluates the age against the supplied clock", async () => {
    await makeFullyCompliant();
    // The same document, judged a year later.
    const readiness = await canRequestLive(
      database.collect,
      business,
      new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    );
    expect(readiness.unmet.find((u) => u.code === "proof_of_address")?.reason).toBe("expired");
  });
});

describe("per-director requirements", () => {
  it("requires BVN and NIN for every active director, naming the ones missing", async () => {
    await makeFullyCompliant();
    const second = await addDirector({ bvn: false, nin: false, isPep: false, name: "Chidi" });
    await addDocument("director_id", { directorId: second });

    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.ready).toBe(false);
    const bvn = readiness.unmet.find((u) => u.code === "director_bvn");
    const nin = readiness.unmet.find((u) => u.code === "director_nin");
    expect(bvn?.detail).toContain("Chidi");
    expect(nin?.detail).toContain("Chidi");
    // The public id lets the dashboard link straight to the right director.
    expect(bvn?.directorPublicId).toBeDefined();
  });

  it("requires identification for every active director", async () => {
    await makeFullyCompliant();
    await addDirector({ bvn: true, nin: true, isPep: false, name: "Ngozi" });
    const readiness = await canRequestLive(database.collect, business);
    const entry = readiness.unmet.find((u) => u.code === "director_id");
    expect(entry?.reason).toBe("missing");
    expect(entry?.detail).toContain("Ngozi");
  });

  it("ignores inactive directors", async () => {
    // A resigned director should not block an application forever.
    const directorId = await makeFullyCompliant();
    const resigned = await addDirector({ bvn: false, nin: false, isPep: null, name: "Former" });
    await database.query(
      `UPDATE collect.business_directors SET is_active = false WHERE id = $1`,
      [resigned],
    );
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.ready).toBe(true);
    expect(directorId).toBeGreaterThan(0);
  });

  it("reports a pending director document distinctly from a missing one", async () => {
    await makeFullyCompliant();
    const second = await addDirector({ bvn: true, nin: true, isPep: false, name: "Emeka" });
    await addDocument("director_id", { directorId: second, status: "pending" });
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.unmet.find((u) => u.code === "director_id")?.reason).toBe("pending_review");
  });
});

describe("the PEP declaration", () => {
  it("is incomplete while any director has not answered", async () => {
    // NULL means the question was never put to them, which is not the same as a
    // declared "no" and must not pass as one.
    await makeFullyCompliant();
    const second = await addDirector({ bvn: true, nin: true, isPep: null, name: "Unanswered" });
    await addDocument("director_id", { directorId: second });

    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.ready).toBe(false);
    const entry = readiness.unmet.find((u) => u.code === "pep_declaration");
    expect(entry?.reason).toBe("declaration_incomplete");
    expect(entry?.detail).toContain("Unanswered");
  });

  it("is satisfied by an explicit yes, not only a no", async () => {
    await makeFullyCompliant();
    const second = await addDirector({ bvn: true, nin: true, isPep: true, name: "Declared" });
    await addDocument("director_id", { directorId: second });
    await database.query(
      `UPDATE collect.business_directors SET pep_details = 'Former commissioner'
        WHERE id = $1`,
      [second],
    );
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.unmet.find((u) => u.code === "pep_declaration")).toBeUndefined();
  });

  it("still requires the declaration document itself", async () => {
    await makeFullyCompliant();
    await database.query(
      `DELETE FROM collect.business_documents
        WHERE business_id = $1 AND document_type = 'pep_declaration'`,
      [business],
    );
    const readiness = await canRequestLive(database.collect, business);
    expect(readiness.unmet.find((u) => u.code === "pep_declaration")?.reason).toBe("missing");
  });
});

describe("tenant separation", () => {
  it("does not count another business's documents", async () => {
    await makeFullyCompliant();
    const other = await seedBusiness(database);
    const readiness = await canRequestLive(database.collect, other);
    expect(readiness.ready).toBe(false);
    expect(readiness.satisfiedRequirements).toBe(0);
  });
});
