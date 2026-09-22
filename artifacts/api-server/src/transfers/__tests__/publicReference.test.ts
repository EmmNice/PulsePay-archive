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
 * Internally, `PP-XFER-<id>` remains the ledger join only. New transfers persist the random public
 * reference before dispatch, submit that exact value to 9PSB, and use it for status queries.
 * Historical rows without a persisted provider correlation still fall back to their original
 * `PP-XFER-<id>` wire value. The assertions below pin both halves of that split.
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
  transferProviderReference,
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

describe("provider status-query reference selection", () => {
  it("uses the persisted submitted correlation for new and captured legacy rows", () => {
    expect(transferProviderReference({ id: 8, gatewayReference: "PPY632PPXOMZKD" }))
      .toBe("PPY632PPXOMZKD");
  });

  it("does not mistake a backfilled public reference for a legacy provider correlation", () => {
    const historical = {
      id: 8,
      gatewayReference: null,
      publicReference: "PPY632PPXOMZKD",
    };
    expect(transferProviderReference(historical)).toBe("PP-XFER-8");
  });
});

// ── The split between the two references ────────────────────────────────────

const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the internal join and provider correlation stay distinct", () => {
  const storage = codeOnly(read("storage.ts"));
  const routes = codeOnly(read("routes/routes.ts"));
  const providerAdapter = codeOnly(read("psb-transfers.ts"));
  const webhookHandler = codeOnly(read("webhooks/handleInboundWebhook.ts"));

  it("still derives PP-XFER-<id> as the ledger join key", () => {
    expect(storage).toMatch(/return `PP-XFER-\$\{transferId\}`/);
  });

  it("persists one generated opaque reference before dispatch", () => {
    expect(routes).toMatch(/const transferReference = generatePublicReference\(\)/);
    expect(routes).toMatch(/publicReference: transferReference/);
    expect(routes).toMatch(/gatewayReference: transferReference/);
  });

  it("sends the opaque persisted reference to 9PSB", () => {
    expect(routes).toMatch(/reference: transferReference/);
    expect(providerAdapter).toMatch(/reference: params\.reference/);
    expect(routes).not.toMatch(/reference: `PP-XFER-\$\{transfer\.id\}`/);
  });

  it("uses the shared legacy-safe selector for every status query", () => {
    expect(routes.match(/transferProviderReference\(/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it("never correlates a provider reversal by a backfilled public reference", () => {
    const start = webhookHandler.indexOf("async function applyPayoutReversal");
    const lookup = webhookHandler.slice(start, webhookHandler.indexOf("const [transfer]", start));
    expect(start).toBeGreaterThan(-1);
    expect(lookup).toContain("bankTransfers.gatewayReference");
    expect(lookup).toContain("isNull(bankTransfers.gatewayReference)");
    expect(lookup).not.toContain("bankTransfers.publicReference");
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
     *
     * The condition moved into a `referenceOverride` branch when internal-reference dropping was
     * added (below), so this now asserts the substitution and the fall-through separately: PP-XFER
     * with a public reference is replaced; a reference that is neither public nor internal is left.
     */
    expect(counterparty).toMatch(/if \(publicReference\) referenceOverride = \{ gatewayTransactionReference: publicReference \}/);
  });

  it("drops an internal reconciliation reference so no client shows it", () => {
    /*
     * A reversal's `XFER-REFUND-<id>` is not a customer reference. It has no public substitute, so
     * it is nulled here and the client falls back to the wallet reference — the fix for the reported
     * "XFER-REFUND-7 still showing", applied server-side so web and every historical row are covered.
     */
    expect(counterparty).toMatch(/isInternalReference\(row\.gatewayTransactionReference\)/);
    expect(counterparty).toMatch(/referenceOverride = \{ gatewayTransactionReference: null \}/);
  });

  it("strips internal wording from the note on the way out, for existing rows too", () => {
    // "(admin-approved)" on a reversal, reported. Cleaned in the serializer, so it is fixed on read.
    expect(counterparty).toMatch(/sanitizeCustomerNote\(row\.note\)/);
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



/**
 * The internal join key never reaches a customer, and one transfer has one reference.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported from a live transfer: the success screen showed `Reference: PP-XFER-6` while the detail
 * screen for the SAME transfer showed `PP0BJDQ7JYRDRX`. Three identifiers, two screens, and the one
 * labelled "Reference" on the receipt was the internal sequential join key.
 *
 * This is the half of #493 that was missed. That change added `public_reference` and rewrote it into
 * the transactions LIST response — so the detail screen was already right — but the transfer route's
 * `receipt` block built its own `reference: externalRef`, which falls back to
 * `PP-XFER-<bank_transfers.id>` whenever the provider returns no reference of its own. That is every
 * transfer 9PSB does not acknowledge, so in practice the receipt disclosed PulsePay's cumulative
 * transfer count to the customer and to the recipient's bank.
 *
 * Source-level, because the property is which VALUE is placed in a response field. A runtime test
 * would need the provider stubbed and would still not prove the fallback is unreachable.
 */
describe("the receipt shows the customer-facing reference, not the join key", () => {
  const routes = read("routes/routes.ts");
  /** Comments quote the old code to explain it; only code can break the rule. */
  const code = routes.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("no longer puts the provider/join reference on the receipt", () => {
    // The exact expression that leaked.
    expect(code).not.toMatch(/reference:\s*externalRef/);
  });

  it("puts the customer-facing reference there instead", () => {
    expect(code).toMatch(/reference:\s*customerFacingRef/);
  });

  it("derives it from the transfer's public reference", () => {
    expect(code).toMatch(/const customerFacingRef\s*=[\s\S]{0,120}transfer\.publicReference/);
  });

  it("falls back to the ledger UUID, never to PP-XFER-<id>", () => {
    /*
     * The fallback is the whole point. A random UUID is useless to a customer but discloses
     * nothing; the sequential id is precisely what must not be shown. A missing public reference is
     * a defect to find in the logs, not a reason to reintroduce the leak.
     */
    const at = code.indexOf("const customerFacingRef");
    expect(at).toBeGreaterThan(-1);
    const decl = code.slice(at, code.indexOf(";", at));
    expect(decl).toContain("ledgerRowReference");
    expect(decl, "the sequential id must not be a fallback").not.toMatch(/PP-XFER-/);
  });

  it("does not invent a provider-returned reference from PulsePay's submitted value", () => {
    const providerAdapter = codeOnly(read("psb-transfers.ts"));
    expect(providerAdapter).toMatch(/transactionReference:\s*null/);
    expect(providerAdapter).not.toMatch(/transactionReference:\s*params\.reference/);
  });

  it("captures the ledger row's own reference to make the fallback possible", () => {
    /*
     * The insert returned only `id`, so there was nothing disclosure-free to fall back to.
     *
     * Asserted on the COMBINED shape, not on `ref: transactions.walletTransactionReference` alone.
     * The internal-transfer route has its own `.returning({ ref: transactions.walletTransactionReference })`
     * with no `id`, so the looser pattern matched THAT and passed while the external route's had
     * been removed — a mutation survived on it. The two-field form appears only here.
     */
    expect(code).toMatch(
      /\.returning\(\{\s*id:\s*transactions\.id,\s*ref:\s*transactions\.walletTransactionReference\s*\}\)/,
    );
  });
});

describe("the detail screen names the same reference the receipt does", () => {
  const detail = fs.readFileSync(
    path.join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "transaction-detail.tsx"),
    "utf8",
  );
  const code = detail
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it('no longer labels PulsePay\'s own reference "Gateway ref"', () => {
    /*
     * Since #493 that field carries PulsePay's customer-facing reference, not the provider's, so
     * the label named the wrong party — and it sat next to a DIFFERENT value called "Reference".
     */
    expect(code).not.toContain('label="Gateway ref"');
  });

  it('gives the customer-facing reference the name "Reference"', () => {
    /*
     * Reads `displayReference`, which is `tx.customerReference ?? publicGatewayRef`.
     *
     * The server now decides which reference to show (`withCounterparties`), because the old
     * fallback ended at `walletTransactionReference` — a UUID — and rendered
     * `Reference  f5a58724-351a-4d6a-…` on any row with no provider reference. `publicGatewayRef`
     * is kept as the second choice so an older response, or one where enrichment failed and
     * served raw rows, still shows the provider reference rather than nothing.
     *
     * Either way the internal keys stay hidden: `customerGatewayReference` still filters
     * `XFER-REFUND-<id>` and `VAULT-AF-…`, which is the leak this test was written for.
     */
    const at = code.indexOf("displayReference &&");
    expect(at).toBeGreaterThan(-1);
    expect(code.slice(at, at + 240)).toContain('label="Reference"');
  });

  it("prefers the server's reference over deriving one on the client", () => {
    // Two definitions of the same string in two languages is how the app and the receipt drift.
    expect(code).toMatch(
      /const displayReference = tx\.customerReference \?\? publicGatewayRef/,
    );
  });

  it("derives the customer reference, hiding internal reconciliation keys", () => {
    expect(code).toMatch(/const publicGatewayRef = customerGatewayReference\(tx\.gatewayTransactionReference\)/);
  });

  it("keeps the ledger UUID, but only claims the name when nothing else can", () => {
    /*
     * The UUID is never dropped — a transaction must not lose its guaranteed-unique identifier,
     * and support indexes it. It simply stops being the thing labelled "Reference" whenever a
     * readable one exists, which is now almost always, because the server derives
     * `TXN-YYYYMMDD-NNNN` for rows with no provider reference.
     *
     * Keyed off `displayReference` rather than `publicGatewayRef` so the fallback follows
     * whatever actually took the "Reference" name above, instead of a narrower condition that
     * would label the UUID "Reference" a second time on the same screen.
     */
    expect(code).toMatch(
      /label=\{displayReference \? 'Transaction ID' : 'Reference'\}/,
    );
  });
});
