/*
 * A bank-rail credit from another PulsePay customer is recognised as a PulsePay transfer — only
 * when the server can prove it — and nothing about the money changes.
 *
 * Drives the real inbound pipeline (`processInboundEvent`: attribution, dedupe, fee, credit, then
 * origin) on in-process Postgres built from the full schema, with only the provider's confirmation
 * and outbound notifications stubbed.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
const pool = {
  query: async (text: string, params?: unknown[]) => client.query(text, params as never[]),
  connect: async () => ({ query: (t: string, p?: unknown[]) => client.query(t, p as never[]), release: () => {} }),
};
vi.mock("../db", () => ({ get db() { return testDb; }, pool, executeRows: async () => [] }));
vi.mock("../db.js", () => ({ get db() { return testDb; }, pool, executeRows: async () => [] }));
vi.mock("../email", async (orig) => ({ ...(await orig<Record<string, unknown>>()), sendEmail: async () => ({ ok: true }) }));
vi.mock("../sms", async (orig) => ({ ...(await orig<Record<string, unknown>>()), sendSms: async () => ({ ok: true }) }));
const inboundFee = { value: 0 };
vi.mock("../fees", async (orig) => ({ ...(await orig<Record<string, unknown>>()), computeInboundFee: async () => inboundFee.value }));

const { users, wallets, virtualAccounts, transactions, bankTransfers, transactionOrigins } = schema;
const { processInboundEvent } = await import("../webhooks/handleInboundWebhook.js");
const { withCounterparties } = await import("../transactions/counterparty.js");
// The shared client rules, by path: the server does not depend on the package, and this test only
// checks that the server's output is labelled the way both apps will label it.
const MONEY_RULES = join(import.meta.dirname, "..", "..", "..", "..", "lib", "money-rules", "src", "index.ts");
const { classifyTransaction, historyTotals } = (await import(/* @vite-ignore */ MONEY_RULES)) as {
  classifyTransaction: (tx: unknown, wallet?: number) => { label: string; category: string; direction: string };
  historyTotals: (txs: unknown[], wallet?: number) => { moneyIn: number };
};
const { decideInboundOrigin, isPartnerBankName } = await import("../transactions/inboundOrigin.js");

const ADA = "user-ada";
const BOLA = "user-bola";
const ADA_ACCT = "1100000001";
const BOLA_ACCT = "1100000002";
let adaWallet = 0;
let bolaWallet = 0;

beforeAll(async () => {
  const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "lib", "db", "package.json"));
  const kit = requireFromDb("drizzle-kit/api") as {
    generateDrizzleJson: (s: unknown) => unknown;
    generateMigration: (a: unknown, b: unknown) => Promise<string[]>;
  };
  for (const st of await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema))) {
    await client.exec(st);
  }
  await client.exec(`CREATE TABLE IF NOT EXISTS sessions (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp NOT NULL)`);

  for (const [id, first, last, acct] of [
    [ADA, "Ada", "Obi", ADA_ACCT],
    [BOLA, "Bola", "Ade", BOLA_ACCT],
  ] as const) {
    await testDb.insert(users).values({
      id,
      email: `${id}@example.com`,
      firstName: first,
      lastName: last,
      isVerified: true,
      onboardingStep: "COMPLETE",
      kycTier: 1,
    } as never);
    const [w] = await testDb.insert(wallets).values({ userId: id, balance: "100000.00" }).returning();
    if (id === ADA) adaWallet = w!.id;
    else bolaWallet = w!.id;
    await testDb.insert(virtualAccounts).values({
      userId: id,
      accountReference: `ref-${id}`,
      accountName: `${first} ${last}`,
      accountNumber: acct,
      bankName: "9PSB",
      bankCode: "120001",
      provider: "psb",
      isActive: true,
    } as never);
  }
}, 120_000);

function provider(confirmedAmount: string) {
  return {
    name: "psb",
    enabled: true,
    authenticate: () => true,
    parse: () => ({ kind: "ignored", providerRef: "x", raw: {} }) as never,
    confirm: async () => ({ confirmed: true, amount: confirmedAmount }),
  } as never;
}

async function deliver(evt: Record<string, unknown>, amount: string) {
  const outcome: { log?: string; reason?: string } = {};
  await processInboundEvent({
    provider: provider(amount),
    evt: { kind: "bank_credit", accountNumber: BOLA_ACCT, amount, raw: {}, ...evt } as never,
    tag: "[test]",
    markLog: async (status, reason) => {
      outcome.log = status;
      outcome.reason = reason;
    },
    markQueue: async () => {},
  });
  return outcome;
}

const balance = async (walletId: number) =>
  Number((await testDb.select().from(wallets).where(eq(wallets.id, walletId)))[0]!.balance);
const credits = async (ref: string) =>
  testDb.select().from(transactions).where(eq(transactions.gatewayTransactionReference, ref));
const originOf = async (txId: number) =>
  (await testDb.select().from(transactionOrigins).where(eq(transactionOrigins.transactionId, txId)))[0];

describe("decideInboundOrigin (pure)", () => {
  const base = { recipientUserId: BOLA, senderBankIsPartner: true, bankLink: null } as const;

  it("an account match at the partner bank is a PulsePay transfer", () => {
    expect(decideInboundOrigin({ ...base, senderAccountOwner: { userId: ADA } }).peerKind).toBe("pulsepay");
  });

  it("the same ten digits at another bank are not — NUBANs are only unique within a bank", () => {
    expect(decideInboundOrigin({ ...base, senderBankIsPartner: false, senderAccountOwner: { userId: ADA } }).peerKind).toBe("bank");
  });

  it("ambiguous or unknown accounts are not", () => {
    expect(decideInboundOrigin({ ...base, senderAccountOwner: "ambiguous" }).peerKind).toBe("bank");
    expect(decideInboundOrigin({ ...base, senderAccountOwner: "none" }).peerKind).toBe("bank");
  });

  it("money from your own account is not a transfer from someone else", () => {
    expect(decideInboundOrigin({ ...base, senderAccountOwner: { userId: BOLA } }).peerKind).toBe("bank");
  });

  it("a paired outgoing transfer proves it, unless a known sender account contradicts it", () => {
    const link = { bankTransferId: 9, userId: ADA, transactionId: 3 };
    expect(decideInboundOrigin({ ...base, senderBankIsPartner: false, senderAccountOwner: "none", bankLink: link })).toMatchObject({
      peerKind: "pulsepay",
      peerUserId: ADA,
      matchMethod: "bank_transfer_link",
      linkedBankTransferId: 9,
    });
    expect(decideInboundOrigin({ ...base, senderAccountOwner: { userId: "someone-else" }, bankLink: link }).peerKind).toBe("bank");
  });

  it("recognises the partner bank however the sender spells it", () => {
    for (const n of ["9PSB", "9 Payment Service Bank", "9 PAYMENT SERVICE BANK LTD"]) expect(isPartnerBankName(n), n).toBe(true);
    for (const n of ["GTBank", "", null, "Opay"]) expect(isPartnerBankName(n as never)).toBe(false);
  });
});

describe("a bank-rail credit from another PulsePay customer, end to end", () => {
  it("credits the receiver exactly as before and records who sent it", async () => {
    const adaBefore = await balance(adaWallet);
    const bolaBefore = await balance(bolaWallet);

    const outcome = await deliver(
      { providerRef: "NIP-ADA-1", senderName: "ADA OBI", senderAccountNumber: ADA_ACCT, senderBank: "9 PAYMENT SERVICE BANK" },
      "5000.00",
    );
    expect(outcome.log).toBe("processed");

    expect(await balance(bolaWallet)).toBeCloseTo(bolaBefore + 5000, 2);
    // The sender's wallet is not touched by a credit to someone else.
    expect(await balance(adaWallet)).toBeCloseTo(adaBefore, 2);

    const rows = await credits("NIP-ADA-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe("funding");
    expect(Number(rows[0]!.amount)).toBe(5000);

    const origin = await originOf(rows[0]!.id);
    expect(origin).toMatchObject({ userId: BOLA, peerKind: "pulsepay", peerUserId: ADA, matchMethod: "sender_account" });
    expect(origin!.peerAccountLast4).toBe("0001");
  });

  it("history names the sender as a PulsePay customer, and the shared rules label it a transfer", async () => {
    const [row] = await credits("NIP-ADA-1");
    const [shown] = await withCounterparties([row!], bolaWallet);
    expect(shown).toMatchObject({ counterpartyName: "Ada Obi", counterpartyBank: "PulsePay", counterpartyIsPulsePay: true });

    const meta = classifyTransaction(shown as never, bolaWallet);
    expect(meta).toMatchObject({ label: "Transfer received", category: "transfer", direction: "in" });
    // The total is identical with or without the label.
    expect(historyTotals([shown as never], bolaWallet).moneyIn).toBe(historyTotals([row as never], bolaWallet).moneyIn);
  });

  it("a redelivered webhook credits nothing twice and records no second origin", async () => {
    const before = await balance(bolaWallet);
    await deliver(
      { providerRef: "NIP-ADA-1", senderName: "ADA OBI", senderAccountNumber: ADA_ACCT, senderBank: "9 PAYMENT SERVICE BANK" },
      "5000.00",
    );
    expect(await balance(bolaWallet)).toBeCloseTo(before, 2);
    expect(await credits("NIP-ADA-1")).toHaveLength(1);
    const origins = await testDb.select().from(transactionOrigins).where(eq(transactionOrigins.providerRef, "NIP-ADA-1"));
    expect(origins).toHaveLength(1);
  });

  it("the same account number from another bank is an ordinary bank sender", async () => {
    await deliver({ providerRef: "NIP-GT-1", senderName: "ADA OBI", senderAccountNumber: ADA_ACCT, senderBank: "GTBank" }, "700.00");
    const [row] = await credits("NIP-GT-1");
    expect(await originOf(row!.id)).toMatchObject({ peerKind: "bank", peerUserId: null, peerName: "ADA OBI", peerBank: "GTBank" });
    const [shown] = await withCounterparties([row!], bolaWallet);
    expect(shown!.counterpartyIsPulsePay).toBeUndefined();
    expect(classifyTransaction(shown as never, bolaWallet).label).toBe("Money added");
  });

  it("another customer cannot read the origin of someone else's row", async () => {
    const [row] = await credits("NIP-ADA-1");
    const [asAda] = await withCounterparties([row!], adaWallet);
    expect(asAda!.counterpartyIsPulsePay).toBeUndefined();
    expect(asAda!.counterpartyName ?? null).toBeNull();
  });
});

describe("pairing with the sender's own outgoing transfer", () => {
  let transferId = 0;
  let debitId = 0;

  beforeAll(async () => {
    const [t] = await testDb.insert(bankTransfers).values({
      userId: ADA,
      walletId: adaWallet,
      amount: "2500.00",
      fee: "10.00",
      recipientBankCode: "120001",
      recipientBankName: "9PSB",
      recipientAccountNumber: BOLA_ACCT,
      recipientAccountName: "BOLA ADE",
      status: "completed",
    } as never).returning();
    transferId = t!.id;
    const [d] = await testDb.insert(transactions).values({
      fromWalletId: adaWallet,
      amount: "2500.00",
      type: "bank_transfer",
      direction: "DEBIT",
      status: "completed",
      gatewayTransactionReference: `PP-XFER-${transferId}`,
    } as never).returning();
    debitId = d!.id;
  });

  it("links both sides when the credit matches it, even with no sender account in the webhook", async () => {
    await deliver({ providerRef: "NIP-LINK-1", senderName: "ADA OBI" }, "2500.00");
    const [credit] = await credits("NIP-LINK-1");
    expect(await originOf(credit!.id)).toMatchObject({
      peerKind: "pulsepay",
      peerUserId: ADA,
      matchMethod: "bank_transfer_link",
      linkedBankTransferId: transferId,
      linkedTransactionId: debitId,
    });
    // The sender's debit now says who received it.
    expect(await originOf(debitId)).toMatchObject({ userId: ADA, direction: "out", peerKind: "pulsepay", peerUserId: BOLA });
    const [debit] = await testDb.select().from(transactions).where(eq(transactions.id, debitId));
    const [shown] = await withCounterparties([debit!], adaWallet);
    expect(shown).toMatchObject({ counterpartyName: "Bola Ade", counterpartyIsPulsePay: true });
    expect(classifyTransaction(shown as never, adaWallet).label).toBe("Transfer sent");
  });

  it("a second identical credit is not paired with the same transfer", async () => {
    await deliver({ providerRef: "NIP-LINK-2", senderName: "ADA OBI" }, "2500.00");
    const [credit] = await credits("NIP-LINK-2");
    expect(await originOf(credit!.id)).toMatchObject({ peerKind: "bank", linkedBankTransferId: null });
    const linked = await testDb
      .select()
      .from(transactionOrigins)
      .where(and(eq(transactionOrigins.linkedBankTransferId, transferId), eq(transactionOrigins.direction, "in")));
    expect(linked).toHaveLength(1);
  });
});

describe("the statement agrees with the ledger and names the PulsePay sender", () => {
  it("uses the server's rows and balances, and labels the peer credit", async () => {
    const { assembleStatement } = await import("../statements.js");
    const from = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const to = new Date(Date.now() + 60 * 1000);
    const data = await assembleStatement({ userId: BOLA, from, to });

    const ledger = await testDb.select().from(transactions).where(eq(transactions.toWalletId, bolaWallet));
    const ledgerCredits = ledger.reduce((sum, r) => sum + Number(r.amount), 0);
    expect(data.totals.credits).toBeCloseTo(ledgerCredits, 2);
    expect(data.totals.count).toBe(ledger.length);

    // Closing balance is the ledger's own running balance, which matches the wallet.
    expect(data.closingBalance).toBeCloseTo(await balance(bolaWallet), 2);
    expect(data.closingBalance! - data.openingBalance!).toBeCloseTo(ledgerCredits, 2);

    const peerRow = data.rows.find((r) => r.description.includes("Ada Obi · PulsePay"));
    expect(peerRow, data.rows.map((r) => r.description).join(" | ")).toBeTruthy();
    expect(peerRow!.credit).toBe(5000);
    // The other bank's sender keeps its own label.
    expect(data.rows.some((r) => r.description.includes("ADA OBI · GTBank"))).toBe(true);
  });
});

describe("a PulsePay-to-PulsePay credit is not charged the from-other-banks inbound fee", () => {
  it("the bank sender pays the inbound fee; the PulsePay sender's credit lands in full", async () => {
    inboundFee.value = 25;
    try {
      await deliver({ providerRef: "NIP-FEE-BANK", senderName: "SOMEONE", senderAccountNumber: "0123456789", senderBank: "GTBank" }, "1000.00");
      await deliver({ providerRef: "NIP-FEE-PEER", senderName: "ADA OBI", senderAccountNumber: ADA_ACCT, senderBank: "9PSB" }, "1000.00");
    } finally {
      inboundFee.value = 0;
    }
    const [bank] = await credits("NIP-FEE-BANK");
    const [peer] = await credits("NIP-FEE-PEER");
    expect(Number(bank!.amount)).toBe(975);
    expect(Number(peer!.amount)).toBe(1000);
    expect(await originOf(peer!.id)).toMatchObject({ peerKind: "pulsepay" });
  });
});
