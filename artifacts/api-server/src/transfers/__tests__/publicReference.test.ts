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
    const refs = Array.from({ length: 2000 }, () => generatePublicReference());
    const sorted = [...refs].sort();
    expect(sorted).not.toEqual(refs);
    expect(new Set(refs).size).toBe(refs.length);
  });

  it("excludes the characters that cannot be read down a phone line", () => {
    const sample = Array.from({ length: 500 }, () => generatePublicReference()).join("");
    for (const forbidden of ["I", "L", "O", "U"]) {
      expect(sample.includes(forbidden), `alphabet contains ${forbidden}`).toBe(false);
    }
  });

  it("draws every symbol of the alphabet, so no modulo bias narrows it", () => {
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

const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
const codeOnly = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the internal join and provider correlation stay distinct", () => {
  const storage = codeOnly(read("storage.ts"));
  const routes = codeOnly((read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts")));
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
    expect(counterparty).toMatch(/gatewayTransactionReference: publicReference/);
  });

  it("reads it on the query that already loads the transfer, not a new one", () => {
    const block = counterparty.slice(counterparty.indexOf("from(bankTransfers)") - 900);
    expect(block).toMatch(/publicReference: bankTransfers\.publicReference/);
  });

  it("leaves a transfer with no public reference showing its original reference", () => {
    expect(counterparty).toMatch(/if \(publicReference\) referenceOverride = \{ gatewayTransactionReference: publicReference \}/);
  });

  it("drops an internal reconciliation reference so no client shows it", () => {
    expect(counterparty).toMatch(/isInternalReference\(row\.gatewayTransactionReference\)/);
    expect(counterparty).toMatch(/referenceOverride = \{ gatewayTransactionReference: null \}/);
  });

  it("strips internal wording from the note on the way out, for existing rows too", () => {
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
    expect(ddl).toMatch(/transactions_bank_transfer_ref_key/);
    expect(ddl).toMatch(/WHERE type = 'bank_transfer'/);
  });

  it("backfills existing rows through the same generator, not a second SQL implementation", () => {
    expect(ddl).toMatch(/generatePublicReference\(\)/);
    expect(ddl).not.toMatch(/md5\(|gen_random_uuid\(/);
  });
});

describe("the receipt shows the customer-facing reference, not the join key", () => {
  const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));
  const code = routes.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("no longer puts the provider/join reference on the receipt", () => {
    expect(code).not.toMatch(/reference:\s*externalRef/);
  });

  it("puts the customer-facing reference there instead", () => {
    expect(code).toMatch(/reference:\s*customerFacingRef/);
  });

  it("derives it from the transfer's public reference", () => {
    expect(code).toMatch(/const customerFacingRef\s*=[\s\S]{0,120}transfer\.publicReference/);
  });

  it("falls back to the ledger UUID, never to PP-XFER-<id>", () => {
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
    expect(code).not.toContain('label="Gateway ref"');
  });

  it('gives the customer-facing reference the name "Reference"', () => {
    const at = code.indexOf("displayReference &&");
    expect(at).toBeGreaterThan(-1);
    expect(code.slice(at, at + 240)).toContain('label="Transaction Reference"');
  });

  it("prefers the server's reference over deriving one on the client", () => {
    expect(code).toMatch(
      /const displayReference = tx\.customerReference \?\? publicGatewayRef/,
    );
  });

  it("derives the customer reference, hiding internal reconciliation keys", () => {
    expect(code).toMatch(/const publicGatewayRef = customerGatewayReference\(tx\.gatewayTransactionReference\)/);
  });

  it("keeps the ledger UUID, but only claims the name when nothing else can", () => {
    expect(code).toMatch(
      /label=\{displayReference \? 'Transaction ID' : 'Transaction Reference'\}/,
    );
  });
});
