import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

const RESPONSE_CODE_TABLE: { code: string; label: string; outcome: "settled" | "requery" | "failed" }[] = [
  { code: "00", label: "Approved or completed successfully",     outcome: "settled" },

  { code: "09", label: "Request Processing In Progress",         outcome: "requery" },
  { code: "96", label: "System malfunction / TSQ required",      outcome: "requery" },
  { code: "97", label: "Timeout waiting for response / TSQ",     outcome: "requery" },
  { code: "98", label: "Exceeds cash limit / TSQ required",      outcome: "requery" },
  { code: "99", label: "Unknown / TSQ required",                 outcome: "requery" },

  { code: "03", label: "Invalid sender",                         outcome: "failed" },
  { code: "05", label: "Do not honour",                          outcome: "failed" },
  { code: "06", label: "Dormant account",                        outcome: "failed" },
  { code: "07", label: "Invalid account",                        outcome: "failed" },
  { code: "08", label: "Account name mismatch",                  outcome: "failed" },
  { code: "12", label: "Invalid transaction",                    outcome: "failed" },
  { code: "13", label: "Invalid amount",                         outcome: "failed" },
  { code: "15", label: "No routing to destination",              outcome: "failed" },
  { code: "16", label: "Unknown bank code",                      outcome: "failed" },
  { code: "17", label: "Invalid channel",                        outcome: "failed" },
  { code: "25", label: "Unable to locate record",                outcome: "failed" },
  { code: "26", label: "Duplicate record",                       outcome: "failed" },
  { code: "34", label: "Suspected fraud",                        outcome: "failed" },
  { code: "47", label: "Transaction not permitted to sender",    outcome: "failed" },
  { code: "51", label: "Insufficient funds",                     outcome: "failed" },
  { code: "57", label: "Transaction not permitted to sender",    outcome: "failed" },
  { code: "58", label: "Transaction not permitted on channel",   outcome: "failed" },
  { code: "61", label: "Transfer limit exceeded",                outcome: "failed" },
  { code: "63", label: "Security violation",                     outcome: "failed" },
  { code: "65", label: "Exceeds withdrawal frequency",           outcome: "failed" },
  { code: "74", label: "Reserved for future use",                outcome: "failed" },
  { code: "91", label: "Beneficiary bank not available",         outcome: "failed" },
  { code: "92", label: "Routing error",                          outcome: "failed" },
  { code: "94", label: "Duplicate transaction",                  outcome: "failed" },
];

const DELIBERATE_DIVERGENCE = { code: "68", label: "Response Received Too Late" };

const TERMINAL = ["SUCCESS", "FAILED"];

let respondCode = "00";
const calls: { url: string; body: any }[] = [];
const seenUrls = () => calls.map((c) => c.url);
const lastBody = (fragment: string) =>
  [...calls].reverse().find((c) => c.url.includes(fragment))?.body;

beforeEach(() => {
  respondCode = "00";
  calls.length = 0;
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (/authenticate|token/i.test(url)) {
      return new Response(
        JSON.stringify({ accessToken: "stub-token", access_token: "stub-token", expiresIn: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    let body: any;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = String(init?.body ?? "");
    }
    calls.push({ url, body });
    return new Response(
      JSON.stringify({
        responseCode: respondCode,
        message: "Transaction processed",
        status: respondCode === "00" ? "SUCCESS" : "",
        data: {},
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const dispatch = async (code: string) => {
  respondCode = code;
  const transfers = await import("../psb-transfers");
  return transfers.sendMoney({
    amount: 5_000,
    reference: "PP-XFER-1",
    narration: "PulsePay Transfer",
    destinationBankCode: "000014",
    destinationAccountNumber: "0123456789",
    destinationAccountName: "JOHN A DOE",
    sourceAccountNumber: "1100000001",
  });
};

const requery = async (code: string) => {
  respondCode = code;
  const transfers = await import("../psb-transfers");
  return transfers.getDisbursementStatus("PP-XFER-1");
};

describe("9PSB §1 response codes → disbursement status", () => {
  it("maps 00 to SUCCESS on dispatch", async () => {
    expect((await dispatch("00")).status).toBe("SUCCESS");
  });

  it.each(RESPONSE_CODE_TABLE.filter((r) => r.outcome === "failed"))(
    "reports $code ($label) as FAILED — the document calls it failed",
    async ({ code }) => {
      expect((await dispatch(code)).status).toBe("FAILED");
    },
  );

  it.each(RESPONSE_CODE_TABLE.filter((r) => r.outcome === "requery"))(
    "never reports $code ($label) as FAILED — 9PSB say TSQ, and it can return 00",
    async ({ code }) => {
      const { status } = await dispatch(code);
      expect(TERMINAL).not.toContain(status);
      expect(["PENDING", "PROCESSING"]).toContain(status);
    },
  );

  it(`treats ${DELIBERATE_DIVERGENCE.code} (${DELIBERATE_DIVERGENCE.label}) as non-terminal on purpose`, async () => {
    const { status } = await dispatch(DELIBERATE_DIVERGENCE.code);
    expect(TERMINAL).not.toContain(status);
  });

  it("does not let a success-sounding message override an ambiguous code", async () => {
    expect((await dispatch("96")).status).not.toBe("SUCCESS");
    expect((await dispatch("96")).status).not.toBe("FAILED");
  });

  it("treats a missing or unrecognised code as FAILED rather than settled", async () => {
    expect((await dispatch("")).status).toBe("FAILED");
    expect((await dispatch("XX")).status).toBe("FAILED");
  });
});

describe("dispatch and requery cannot disagree", () => {
  it.each([...RESPONSE_CODE_TABLE, { ...DELIBERATE_DIVERGENCE, outcome: "requery" as const }])(
    "$code resolves identically whether it arrives at dispatch or at requery",
    async ({ code }) => {
      const dispatched = await dispatch(code);
      const requeried = await requery(code);
      expect(dispatched.status).toBe(requeried.status);
    },
  );

  it("routes dispatch and requery to their documented endpoints", async () => {
    calls.length = 0;
    await dispatch("00");
    await requery("00");
    expect(seenUrls().some((u) => u.includes("wallet_other_banks"))).toBe(true);
    expect(seenUrls().some((u) => u.includes("wallet_requery"))).toBe(true);
  });
});

describe("§8 TSQ request shape — the lookup must be able to find the transfer", () => {
  it("dates a transaction by its West Africa Time calendar day, not UTC", async () => {
    const waas = await import("../psb-waas");
    expect(waas.toPsbApiDate(new Date("2026-09-01T23:30:00.000Z"))).toBe("2026-09-02");
    expect(waas.toPsbApiDate(new Date("2026-09-02T14:00:00.000Z"))).toBe("2026-09-02");
    expect(waas.toPsbApiDate(new Date("2026-09-02T22:59:00.000Z"))).toBe("2026-09-02");
    expect(waas.toPsbApiDate(new Date("2025-12-31T23:30:00.000Z"))).toBe("2026-01-01");
  });

  it("rejects an unparseable date rather than sending a wrong one", async () => {
    const waas = await import("../psb-waas");
    expect(() => waas.toPsbApiDate("not-a-date")).toThrow(/yyyy-MM-dd/);
  });

  it("sends amount only when it is the Integer the document declares", async () => {
    const transfers = await import("../psb-transfers");
    respondCode = "00";

    await transfers.getDisbursementStatus("PP-XFER-1", { amount: 5000, accountNumber: "1100000001" });
    expect(lastBody("wallet_requery").amount).toBe(5000);

    await transfers.getDisbursementStatus("PP-XFER-2", { amount: 100.5, accountNumber: "1100000001" });
    const body = lastBody("wallet_requery");
    expect(body).not.toHaveProperty("amount");
    expect(body.transactionId).toBe("PP-XFER-2");
  });

  it("always sends transactionId, even with no context at all", async () => {
    const transfers = await import("../psb-transfers");
    await transfers.getDisbursementStatus("PP-XFER-3");
    expect(lastBody("wallet_requery")).toEqual({ transactionId: "PP-XFER-3" });
  });
});

describe("the refund trigger is reachable only from a documented failure", () => {
  it("only ever produces FAILED for codes the document marks failed", async () => {
    const documentedFailures = new Set(
      RESPONSE_CODE_TABLE.filter((r) => r.outcome === "failed").map((r) => r.code),
    );
    const weCallFailed: string[] = [];
    for (const { code } of [...RESPONSE_CODE_TABLE, DELIBERATE_DIVERGENCE]) {
      if ((await dispatch(code)).status === "FAILED") weCallFailed.push(code);
    }
    expect(weCallFailed.length).toBeGreaterThan(0);
    for (const code of weCallFailed) {
      expect(documentedFailures.has(code)).toBe(true);
    }
  });
});
