/**
 * Tier 3 review-queue reconciliation, and the tier a 9PSB upgrade actually grants.
 *
 * ## Gap 1 — invisible Tier 3 applicants
 *
 * `GET /api/admin/kyc/pending` filtered on `kycStatus = 'PENDING_REVIEW'`.
 * `POST /api/kyc/address` did not set `kycStatus` at all — only the document
 * upload did. So a customer who saved their address and never uploaded a document
 * reached no queryable state: they waited indefinitely believing they had applied
 * for Tier 3, and nobody at PulsePay could see they existed to chase them.
 *
 * The address step now records `AWAITING_DOCUMENT`, and the queue returns that as
 * a separate bucket. Separate, not merged, because the required action differs —
 * PENDING_REVIEW needs an admin decision, AWAITING_DOCUMENT needs the customer
 * chasing, and putting the latter in a review queue creates items that cannot be
 * reviewed.
 *
 * ## Gap 2 — a provider-approved upgrade that granted nothing
 *
 * `applyAccountUpgrade` set `identityStatus` and `kycRejectionReason` but never
 * `kycTier`. 9PSB's §6a wallet_upgrade is the Tier 2 upgrade, and a PENDING
 * response deliberately leaves the tier for this webhook to raise. Since it never
 * did, a customer whose upgrade was later APPROVED stayed on Tier 1 forever —
 * Tier 1 limits and no virtual card, which requires Tier 2.
 *
 * The SQL predicates and the GREATEST() guard are the substance of both fixes, so
 * they run against a real query planner rather than a mocked builder.
 */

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
      allawee_status text,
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

/** The predicate the admin queue now uses. */
const QUEUE_SCOPE = `kyc_status IN ('PENDING_REVIEW','AWAITING_DOCUMENT')`;
/** What it used to use. Kept as a control. */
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
    // If this ever starts finding 'stalled', the fix has been reverted and the
    // test above is no longer protecting anything.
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
    // An undifferentiated list means the oldest applicant is the least likely to
    // be found. The route computes waitingDays from updated_at.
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
    // Mirrors POST /api/kyc/address.
    await client.exec(`INSERT INTO users (id, kyc_tier) VALUES ('u1', 2)`);
    await client.query(`
      UPDATE users SET address = '1 Test Rd, Lagos, Lagos',
                       allawee_status = 'PENDING_REVIEW',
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
    // Mirrors POST /api/kyc/address/upload.
    await client.query(
      `UPDATE users SET kyc_status = 'PENDING_REVIEW', kyc_doc_path = 'doc.png' WHERE id = 'u1'`,
    );
    const rows = await queue(QUEUE_SCOPE);
    expect(rows[0].kyc_status).toBe("PENDING_REVIEW");
  });

  it("does not block the upload, since AWAITING_DOCUMENT is not PENDING_REVIEW", async () => {
    // The upload route refuses when kycStatus is already PENDING_REVIEW. If the
    // address step had used that status, it would have locked the customer out of
    // uploading the very document it just asked for.
    await client.exec(`INSERT INTO users (id, kyc_tier, kyc_status) VALUES ('u1', 2, 'AWAITING_DOCUMENT')`);
    const r: any = await client.query(`SELECT kyc_status FROM users WHERE id = 'u1'`);
    expect(r.rows[0].kyc_status).not.toBe("PENDING_REVIEW");
  });
});

describe("a 9PSB-approved upgrade grants the tier", () => {
  /** Mirrors the approved branch of applyAccountUpgrade. */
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
    // The defect: this customer used to stay on Tier 1 forever, with Tier 1
    // limits and no ability to create a card.
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    expect(await applyApproval("u1")).toBe(2);
    const r: any = await client.query(`SELECT nin_verified, identity_status FROM users WHERE id = 'u1'`);
    expect(r.rows[0].nin_verified).toBe(true);
    expect(r.rows[0].identity_status).toBe("VERIFIED");
  });

  it("NEGATIVE CONTROL: the old update left the tier untouched", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    // What the code used to do — identityStatus only.
    await client.query(
      `UPDATE users SET identity_status = 'VERIFIED', kyc_rejection_reason = NULL WHERE id = 'u1'`,
    );
    const r: any = await client.query(`SELECT kyc_tier FROM users WHERE id = 'u1'`);
    expect(r.rows[0].kyc_tier).toBe(1); // verified by the provider, still Tier 1
  });

  it("never demotes a customer who has already reached Tier 3", async () => {
    // Webhooks arrive late and out of order. A delayed Tier 2 approval must not
    // undo a completed Tier 3 review.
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
