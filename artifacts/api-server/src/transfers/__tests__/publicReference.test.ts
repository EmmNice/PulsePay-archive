/**
 * The customer-facing transfer reference must not disclose transfer volume.
 *
 * ## What it replaces, on the surfaces that show it
 *
 * `PP-XFER-<id>` is `bank_transfers.id`, and it was rendered to customers with a copy button
 * (`transaction-detail.tsx`), as "Gateway Ref" on web, printed in statements, and sent to the
 * provider as the transfer reference — which typically appears on the RECIPIENT's bank statement.
 * `PP-XFER-3` therefore told its holder this was the platform's third external transfer ever.
 *
 * It is NOT replaced internally. `PP-XFER-<id>` remains the join key, the provider idempotency key
 * and the requery identifier, because being stable and derivable is exactly what those need. The
 * assertions below pin both halves of that split.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  PUBLIC_REFERENCE_LENGTH,
  PUBLIC_REFERENCE_PREFIX,
  PUBLIC_REFERENCE_RANDOM_CHARS,
  generatePublicReference,
  isPublicReference,
} from "../publicReference.js";

describe("the generated reference", () => {
  it("carries the prefix and the declared number of random characters", () => {
    const ref = generatePublicReference();
    expect(ref.startsWith(PUBLIC_REFERENCE_PREFIX)).toBe(true);
    expect(ref).toHaveLength(PUBLIC_REFERENCE_LENGTH);
    expect(isPublicReference(ref)).toBe(true);
  });

  it("contains no sequential component — 2,000 references share no ordering", () => {
    /*
     * The actual requirement. A reference derived from a counter, a timestamp or anything monotonic
     * would let two holders order their transfers and subtract, which is the disclosure being
     * closed. Sorting the generated set must bear no relation to the order of generation.
     */
    const refs = Array.from({ length: 2000 }, () => generatePublicReference());
    const sorted = [...refs].sort();
    expect(sorted).not.toEqual(refs);
    // And every one is distinct, which 60 bits makes overwhelmingly likely.
    expect(new Set(refs).size).toBe(refs.length);
  });

  it("excludes the characters that cannot be read down a phone line", () => {
    /*
     * `I`, `L`, `O` and `U` are absent by construction: this gets quoted to support and typed back
     * in, and `PP0OI1L` is unreadable. `U` goes too, which is what stops the alphabet spelling
     * anything unfortunate.
     */
    const sample = Array.from({ length: 500 }, () => generatePublicReference()).join("");
    for (const forbidden of ["I", "L", "O", "U"]) {
      expect(sample.includes(forbidden), `alphabet contains ${forbidden}`).toBe(false);
    }
  });

  it("draws every symbol of the alphabet, so no modulo bias narrows it", () => {
    /*
     * A 32-symbol alphabet masked with `& 31` is exactly uniform. Drawing from a
     * non-power-of-two alphabet with `% length` would skew toward the early characters — a
     * "random" identifier that is partially predictable. 20,000 characters over 32 symbols makes an
     * unused symbol a real signal rather than sampling noise.
     */
    const chars = new Set(
      Array.from({ length: 2000 }, () => generatePublicReference().slice(PUBLIC_REFERENCE_PREFIX.length)).join(""),
    );
    expect(chars.size).toBe(32);
  });

  it("has at least 60 bits of entropy", () => {
    expect(PUBLIC_REFERENCE_RANDOM_CHARS * 5).toBeGreaterThanOrEqual(60);
  });
});

describe("isPublicReference", () => {
  it("accepts what the generator produces", () => {
    for (let i = 0; i < 200; i += 1) expect(isPublicReference(generatePublicReference())).toBe(true);
  });

  it("rejects the sequential reference it exists to displace", () => {
    expect(isPublicReference("PP-XFER-3")).toBe(false);
    expect(isPublicReference("PP-XFER-1234")).toBe(false);
  });

  it("is anchored, so nothing appended or prepended passes", () => {
    const ref = generatePublicReference();
    expect(isPublicReference(`${ref}X`)).toBe(false);
    expect(isPublicReference(` ${ref}`)).toBe(false);
    expect(isPublicReference(`x${ref}`)).toBe(false);
  });

  it("rejects the ambiguous characters even in a correctly-shaped string", () => {
    const body = "O".repeat(PUBLIC_REFERENCE_RANDOM_CHARS);
    expect(isPublicReference(`${PUBLIC_REFERENCE_PREFIX}${body}`)).toBe(false);
  });

  it("rejects non-strings rather than coercing them", () => {
    for (const bad of [null, undefined, 12345, {}, []]) {
      expect(isPublicReference(bad as never)).toBe(false);
    }
  });
});

// ── The split between the two references ────────────────────────────────────

const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the internal reference is deliberately unchanged", () => {
  const storage = codeOnly(read("storage.ts"));
  const routes = codeOnly(read("routes/routes.ts"));

  it("still derives PP-XFER-<id> as the ledger join key", () => {
    expect(storage).toMatch(/return `PP-XFER-\$\{transferId\}`/);
  });

  it("still sends PP-XFER-<id> to the provider as reference AND idempotency key", () => {
    /*
     * These must not become random. The provider reference is what a requery looks the transfer up
     * by, and the idempotency key must be derivable from the transfer id so a retry after a lost
     * response cannot create a second payout.
     */
    expect(routes).toMatch(/reference: `PP-XFER-\$\{transfer\.id\}`/);
    expect(routes).toMatch(/idempotencyKey: `PP-XFER-\$\{transfer\.id\}`/);
  });

  it("generates a public reference when the transfer is created", () => {
    expect(routes).toMatch(/publicReference: generatePublicReference\(\)/);
  });
});

describe("the API replaces the internal reference on the way out", () => {
  const counterparty = codeOnly(read("transactions/counterparty.ts"));

  it("overwrites gatewayTransactionReference rather than adding a second field", () => {
    /*
     * Sending both would leave the sequential value in the payload, and both clients render
     * `gatewayTransactionReference` — so the leak would survive. Overwriting means the fix needs no
     * client change and a future client cannot reintroduce it.
     */
    expect(counterparty).toMatch(/gatewayTransactionReference: publicReference/);
  });

  it("reads it on the query that already loads the transfer, not a new one", () => {
    // This module batches specifically to avoid an N+1 on the hottest read path in the product.
    const block = counterparty.slice(counterparty.indexOf("from(bankTransfers)") - 900);
    expect(block).toMatch(/publicReference: bankTransfers\.publicReference/);
  });

  it("leaves a transfer with no public reference showing its original reference", () => {
    /*
     * A row predating the column must keep the only identifier the customer can quote to support,
     * rather than losing it. The substitution is conditional for that reason.
     */
    expect(counterparty).toMatch(/publicReference \? \{ gatewayTransactionReference: publicReference \} : \{\}/);
  });
});

describe("the migration", () => {
  const ddl = read("migrate_transfer_reference.ts");

  it("enforces uniqueness on the public reference at the database", () => {
    expect(ddl).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS bank_transfers_public_reference_key/);
  });

  it("enforces the shape at the database, so a hand-written UPDATE cannot restore a sequence", () => {
    expect(ddl).toMatch(/bank_transfers_public_reference_shape/);
    expect(ddl).toMatch(/\^PP\[0-9A-HJKMNP-TV-Z\]\{12\}\$/);
  });

  it("makes the transfer→refund link unique, which is what the amount-based check could not do", () => {
    expect(ddl).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS bank_transfers_refund_txn_key/);
  });

  it("scopes the statement-line uniqueness to bank transfers only", () => {
    /*
     * `gateway_transaction_reference` carries other providers' identifiers for other flows. A
     * blanket unique index would assert uniqueness over values this migration did not create, and
     * would fail the deploy outright if any unrelated flow legitimately reuses one.
     */
    expect(ddl).toMatch(/transactions_bank_transfer_ref_key/);
    expect(ddl).toMatch(/WHERE type = 'bank_transfer'/);
  });

  it("backfills existing rows through the same generator, not a second SQL implementation", () => {
    expect(ddl).toMatch(/generatePublicReference\(\)/);
    expect(ddl).not.toMatch(/md5\(|gen_random_uuid\(/);
  });
});
