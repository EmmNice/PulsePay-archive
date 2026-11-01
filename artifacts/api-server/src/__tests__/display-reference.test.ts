import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";

import { describe, expect, it } from "vitest";

import {
  displayReferenceFromUuid,
  isSequentialReference,
  uuidPrefixFromDisplayReference,
} from "../transactions/displayReference";
import { customerReference } from "../transactions/customerReference";

describe("the customer-facing transaction reference", () => {
  it("is PP + 12 characters, and the same UUID always gives the same reference", () => {
    const u = "3f2b9c1e-7a44-4c1d-9b2e-0d5f6a7b8c9d";
    const r = displayReferenceFromUuid(u)!;
    expect(r).toMatch(/^PP[0-9A-HJKMNP-TV-Z]{12}$/);
    expect(displayReferenceFromUuid(u)).toBe(r);
  });

  it("decodes back to the UUID's first 15 hex digits, so lookups need no new column", () => {
    for (let i = 0; i < 200; i++) {
      const u = randomUUID();
      const prefix = uuidPrefixFromDisplayReference(displayReferenceFromUuid(u));
      expect(prefix).toBe(u.replace(/-/g, "").slice(0, 15));
    }
  });

  it("accepts the reference as a customer reads it out: spaces, lower case, O for 0, I or L for 1", () => {
    const u = randomUUID();
    const r = displayReferenceFromUuid(u)!;
    const spoken = `${r.slice(0, 2)} ${r.slice(2, 6)} ${r.slice(6, 10)} ${r.slice(10)}`.toLowerCase().replace(/0/g, "o").replace(/1/g, "l");
    expect(uuidPrefixFromDisplayReference(spoken)).toBe(uuidPrefixFromDisplayReference(r));
  });

  it("is not sequential: consecutive rows share nothing guessable", () => {
    const refs = new Set(Array.from({ length: 2000 }, () => displayReferenceFromUuid(randomUUID())));
    expect(refs.size).toBe(2000);
  });

  it("rejects what is not a display reference", () => {
    expect(uuidPrefixFromDisplayReference("REF-PP-72")).toBeNull();
    expect(uuidPrefixFromDisplayReference("PP123")).toBeNull();
    expect(displayReferenceFromUuid("72")).toBeNull();
  });

  it("recognises the old sequential forms", () => {
    expect(isSequentialReference("REF-PP-72")).toBe(true);
    expect(isSequentialReference("TXN-20261031-0072")).toBe(true);
    expect(isSequentialReference("REFUND-12")).toBe(true);
    expect(isSequentialReference("PP-XFER-40")).toBe(true);
    expect(isSequentialReference("9PAREXQHW1W1234567890123")).toBe(false);
  });
});

describe("customerReference (receipts, emails, history)", () => {
  const u = "3f2b9c1e-7a44-4c1d-9b2e-0d5f6a7b8c9d";
  it("keeps a real provider reference", () => {
    expect(customerReference({ reference: "9PAREXQHW1W1234567890123", transactionId: 72, walletReference: u })).toBe("9PAREXQHW1W1234567890123");
  });
  it("never falls back to the row id when the wallet UUID is known", () => {
    expect(customerReference({ reference: null, transactionId: 72, walletReference: u })).toBe(displayReferenceFromUuid(u));
    expect(customerReference({ reference: "REFUND-12", transactionId: 72, walletReference: u })).toBe(displayReferenceFromUuid(u));
  });
  it("keeps a random wallet UUID passed as the reference (transfer emails shorten it themselves)", () => {
    expect(customerReference({ reference: u, transactionId: 72 })).toBe(u);
  });
});

describe("where it is used", () => {
  const read = (f: string) => fs.readFileSync(path.resolve(__dirname, "..", f), "utf8");
  it("the case screen no longer builds REF-PP-<id>", () => {
    expect(read("support/routes.ts")).not.toContain("formatCustomerTransactionReference(ticket.transactionId)");
    expect(read("support/routes.ts")).toContain("displayReferenceFromUuid(ticket.transactionReference)");
  });
  it("the case lookup accepts the new reference, scoped to the customer's own wallets", () => {
    const svc = read("support/TicketService.ts");
    expect(svc).toContain("uuidPrefixFromDisplayReference(ref)");
    expect(svc).toMatch(/uuidPrefix[\s\S]{0,600}owned/);
  });
});
