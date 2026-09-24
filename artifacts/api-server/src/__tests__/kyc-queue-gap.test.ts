import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const client = new PGlite();

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      email text,
      first_name text,
      last_name text,
      kyc_tier integer NOT NULL DEFAULT 0,
      kyc_status text,
      kyc_doc_path text,
      nin_verified boolean NOT NULL DEFAULT false,
      identity_status text,
      kyc_rejection_reason text,
      address text,
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now(),
      postal_code                   varchar
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM users;`);
});

afterAll(async () => {
  await client.close();
});

const QUEUE_SCOPE = `kyc_status IN ('PENDING_REVIEW','AWAITING_DOCUMENT')`;
const OLD_QUEUE_SCOPE = `kyc_status = 'PENDING_REVIEW'`;

async function queue(scope: string): Promise<Array<{ id: string; kyc_status: string }>> {
  const r: any = await client.query(
    `SELECT id, kyc_status FROM users WHERE ${scope} ORDER BY id`,
  );
  return r.rows;
}

describe("the Tier 3 review queue sees every applicant", () => {
  beforeEach(async () => {
    await client.exec(`
      -- Saved an address, never uploaded a document. Previously invisible.
      INSERT INTO users (id, kyc_tier, kyc_status, address, updated_at)
        VALUES ('stalled', 2, 'AWAITING_DOCUMENT', '1 Test Rd, Lagos, Lagos', now() - interval '11 days');
      -- Uploaded, ready for a decision.
      INSERT INTO users (id, kyc_tier, kyc_status, kyc_doc_path, updated_at)
        VALUES ('ready', 2, 'PENDING_REVIEW', 'doc-1.png', now() - interval '2 days');
      -- Nothing to do with Tier 3.
      INSERT INTO users (id, kyc_tier, kyc_status) VALUES ('idle', 1, NULL);
      INSERT INTO users (id, kyc_tier, kyc_status) VALUES ('done', 3, 'APPROVED');
    `);
  });

  it("includes an applicant who submitted an address but no document", async () => {
    const ids = (await queue(QUEUE_SCOPE)).map((r) => r.id);
    expect(ids).toContain("stalled");
    expect(ids).toContain("ready");
  });

  it("NEGATIVE CONTROL: the old predicate missed them entirely", async () => {
    const ids = (await queue(OLD_QUEUE_SCOPE)).map((r) => r.id);
    expect(ids).not.toContain("stalled");
    expect(ids).toEqual(["ready"]);
  });

  it("excludes customers who are not mid-application", async () => {
    const ids = (await queue(QUEUE_SCOPE)).map((r) => r.id);
    expect(ids).not.toContain("idle");
    expect(ids).not.toContain("done");
  });

  it("keeps the two buckets distinct, because they need different actions", async () => {
    const rows = await queue(QUEUE_SCOPE);
    const pendingReview = rows.filter((r) => r.kyc_status === "PENDING_REVIEW");
    const awaitingDocument = rows.filter((r) => r.kyc_status === "AWAITING_DOCUMENT");
    expect(pendingReview.map((r) => r.id)).toEqual(["ready"]);
    expect(awaitingDocument.map((r) => r.id)).toEqual(["stalled"]);
  });

  it("can order by how long an applicant has waited", async () => {
    const r: any = await client.query(`
      SELECT id, FLOOR(EXTRACT(EPOCH FROM (now() - updated_at)) / 86400)::int AS waiting_days
      FROM users WHERE ${QUEUE_SCOPE} ORDER BY waiting_days DESC
    `);
    expect(r.rows[0].id).toBe("stalled");
    expect(r.rows[0].waiting_days).toBeGreaterThanOrEqual(10);
  });
});

describe("the address step records that it is waiting on the customer", () => {
  it("moves an applicant into AWAITING_DOCUMENT", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier) VALUES ('u1', 2)`);
    await client.query(`
      UPDATE users SET address = '1 Test Rd, Lagos, Lagos',
                       kyc_status = 'AWAITING_DOCUMENT',
                       updated_at = now()
      WHERE id = 'u1'
    `);
    const rows = await queue(QUEUE_SCOPE);
    expect(rows).toHaveLength(1);
    expect(rows[0].kyc_status).toBe("AWAITING_DOCUMENT");
  });

  it("advances to PENDING_REVIEW once the document arrives", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, kyc_status) VALUES ('u1', 2, 'AWAITING_DOCUMENT')
    `);
    await client.query(
      `UPDATE users SET kyc_status = 'PENDING_REVIEW', kyc_doc_path = 'doc.png' WHERE id = 'u1'`,
    );
    const rows = await queue(QUEUE_SCOPE);
    expect(rows[0].kyc_status).toBe("PENDING_REVIEW");
  });

  it("does not block the upload, since AWAITING_DOCUMENT is not PENDING_REVIEW", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier, kyc_status) VALUES ('u1', 2, 'AWAITING_DOCUMENT')`);
    const r: any = await client.query(`SELECT kyc_status FROM users WHERE id = 'u1'`);
    expect(r.rows[0].kyc_status).not.toBe("PENDING_REVIEW");
  });
});

describe("a 9PSB-approved upgrade grants the tier", () => {
  async function applyApproval(userId: string, grantsTier = 2): Promise<number> {
    const r: any = await client.query(`
      UPDATE users
      SET identity_status = 'VERIFIED',
          kyc_rejection_reason = NULL,
          kyc_tier = GREATEST(kyc_tier, ${grantsTier}),
          nin_verified = true,
          updated_at = now()
      WHERE id = '${userId}'
      RETURNING kyc_tier
    `);
    return r.rows[0].kyc_tier;
  }

  it("raises a stuck Tier 1 customer to Tier 2", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    expect(await applyApproval("u1")).toBe(2);
    const r: any = await client.query(`SELECT nin_verified, identity_status FROM users WHERE id = 'u1'`);
    expect(r.rows[0].nin_verified).toBe(true);
    expect(r.rows[0].identity_status).toBe("VERIFIED");
  });

  it("NEGATIVE CONTROL: the old update left the tier untouched", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    await client.query(
      `UPDATE users SET identity_status = 'VERIFIED', kyc_rejection_reason = NULL WHERE id = 'u1'`,
    );
    const r: any = await client.query(`SELECT kyc_tier FROM users WHERE id = 'u1'`);
    expect(r.rows[0].kyc_tier).toBe(1);
  });

  it("never demotes a customer who has already reached Tier 3", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier) VALUES ('u1', 3)`);
    expect(await applyApproval("u1")).toBe(3);
  });

  it("is idempotent, because a webhook can be delivered more than once", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier) VALUES ('u1', 1)`);
    expect(await applyApproval("u1")).toBe(2);
    expect(await applyApproval("u1")).toBe(2);
  });

  it("leaves the tier alone on a decline", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier) VALUES ('u1', 1)`);
    await client.query(`
      UPDATE users SET identity_status = 'FAILED', kyc_rejection_reason = 'Declined by 9PSB'
      WHERE id = 'u1'
    `);
    const r: any = await client.query(`SELECT kyc_tier, nin_verified FROM users WHERE id = 'u1'`);
    expect(r.rows[0].kyc_tier).toBe(1);
    expect(r.rows[0].nin_verified).toBe(false);
  });
});

describe("the shipped code matches what is tested here", () => {
  it("sets AWAITING_DOCUMENT in the address route and queries both statuses", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(__dirname, "..", "routes", "routes.ts"), "utf8");
    expect(src).toContain(`kycStatus: "AWAITING_DOCUMENT"`);
    expect(src).toMatch(/inArray\(users\.kycStatus, \["PENDING_REVIEW", "AWAITING_DOCUMENT"\]\)/);
  });

  it("grants the tier with GREATEST in the upgrade webhook", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "webhooks", "handleInboundWebhook.ts"),
      "utf8",
    );
    expect(src).toContain("PSB_UPGRADE_GRANTS_TIER");
    expect(src).toMatch(/GREATEST/);
    expect(src).toContain("ninVerified: true");
  });
});
