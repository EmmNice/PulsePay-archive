/**
 * A 9PSB response code may only be reported as FAILED if 9PSB call it failed.
 *
 * ## The bug this exists to prevent (it was live)
 *
 * `sendMoney` used to derive its own status inline:
 *
 *     responseCode === "00" ? "SUCCESS" : responseCode === "09" ? "PENDING" : "FAILED"
 *
 * Read the `else` in that expression carefully: EVERY code that is not 00 or 09
 * became FAILED. The WAAS §1 response-code table for Wallet-to-Other-Bank lists
 * 96, 97, 98 and 99 as "TSQ required which can return 00" — the payout may well
 * have gone through; 9PSB are telling us to go and ask. We recorded those as a
 * confirmed failure.
 *
 * FAILED is not a neutral label in this codebase. It is the single status that
 * authorises moving money back:
 *
 *     sendMoney → FAILED → routes.ts → storage.flagTransferForRefund(
 *                            "Provider rejected the payout at dispatch
 *                             (confirmed FAILED response)")
 *
 * So the beneficiary's bank could be credited AND the customer refunded: the
 * same naira leaves the float twice. Worse, the refund approver was shown the
 * word "confirmed", which is exactly the reassurance that stops a human from
 * checking. The approval step bounded the damage; it did not prevent it.
 *
 * The fix was not new logic — `mapDisbursementStatus` already encoded the table
 * correctly and `getDisbursementStatus` and `PsbAdapter` already used it. The
 * defect was that the one function which DISPATCHES money disagreed with the one
 * that INTERPRETS it. That is what the last test here pins: the two must never
 * diverge again, because a divergence is silent and only shows up as a shortfall
 * in the float weeks later.
 *
 * ## Why the table is spelled out below rather than imported
 *
 * The fixture is transcribed from 9PSB's document, so it is an INDEPENDENT
 * statement of the contract. Deriving the expectations from
 * `mapDisbursementStatus` would make this a tautology that passes for any
 * implementation, including the broken one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
// Set before importing psb-waas: it reads these at module load and `psbWaasEnabled`
// gates every request, so a later assignment leaves every call throwing
// "credentials not configured" instead of exercising the mapping.
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

/**
 * WAAS §1 — Wallet-to-Other-Bank response codes, transcribed from the v3 PDF.
 *
 * `outcome` is what the DOCUMENT says, deliberately kept separate from what our
 * code returns, so the two can be compared rather than conflated:
 *
 *   settled   — money moved, terminal
 *   requery   — outcome unknown, 9PSB instruct us to TSQ; can still become 00
 *   failed    — definitively did not go through, reversal expected
 */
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

/**
 * 68 is called out on its own because we KNOWINGLY diverge from the document.
 *
 * The PDF lists 68 ("Response Received Too Late") among the failures. We map it
 * to PENDING instead, and that asymmetry is the point: PENDING costs us a
 * requery, FAILED costs us a refund. "The response arrived too late" is a
 * statement about the response, not about the money — the transfer may well have
 * landed. Treating it as PENDING makes the outcome self-healing via TSQ; the
 * worst case is funds briefly stuck, which a requery resolves. Treating it as
 * FAILED risks paying twice, which nothing resolves.
 *
 * If anyone later "corrects" this to match the PDF, this test should make them
 * argue with the reasoning rather than assume it was an oversight.
 */
const DELIBERATE_DIVERGENCE = { code: "68", label: "Response Received Too Late" };

/** Statuses that let money leave, or come back. Everything else is a wait. */
const TERMINAL = ["SUCCESS", "FAILED"];

let respondCode = "00";
const calls: { url: string; body: any }[] = [];
const seenUrls = () => calls.map((c) => c.url);
const lastBody = (fragment: string) =>
  [...calls].reverse().find((c) => c.url.includes(fragment))?.body;

beforeEach(() => {
  respondCode = "00";
  calls.length = 0;
  /*
   * Stub `fetch`, not the WAAS functions. The whole point is to prove the real
   * call path maps a real provider payload correctly; stubbing
   * `walletToOtherBank` would assert only that the test's own stub was returned,
   * and the original bug lived AFTER that call returned.
   */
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
        // A hostile-but-legal detail: providers do send human text that reads
        // like success next to an ambiguous code. Status must come from the
        // code, never from prose.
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
    idempotencyKey: "PP-XFER-1",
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
    // Diverges from the PDF, which lists it as failed. See DELIBERATE_DIVERGENCE.
    const { status } = await dispatch(DELIBERATE_DIVERGENCE.code);
    expect(TERMINAL).not.toContain(status);
  });

  it("does not let a success-sounding message override an ambiguous code", async () => {
    // The stub replies "Transaction processed" for every code. Only the code counts.
    expect((await dispatch("96")).status).not.toBe("SUCCESS");
    expect((await dispatch("96")).status).not.toBe("FAILED");
  });

  it("treats a missing or unrecognised code as FAILED rather than settled", async () => {
    // Unknown codes must not silently become SUCCESS — that would complete a
    // transfer nobody confirmed. FAILED here is the conservative direction
    // because it cannot release funds to a beneficiary.
    expect((await dispatch("")).status).toBe("FAILED");
    expect((await dispatch("XX")).status).toBe("FAILED");
  });
});

describe("dispatch and requery cannot disagree", () => {
  /*
   * The original defect was precisely a disagreement: getDisbursementStatus used
   * the table, sendMoney used a hand-rolled ternary. Nothing failed loudly —
   * dispatch simply lied and the refund path believed it. Pinning equality
   * across the whole table means any future edit to one side without the other
   * fails here instead of in the float.
   */
  it.each([...RESPONSE_CODE_TABLE, { ...DELIBERATE_DIVERGENCE, outcome: "requery" as const }])(
    "$code resolves identically whether it arrives at dispatch or at requery",
    async ({ code }) => {
      const dispatched = await dispatch(code);
      const requeried = await requery(code);
      expect(dispatched.status).toBe(requeried.status);
    },
  );

  it("routes dispatch and requery to their documented endpoints", async () => {
    // Guards the test itself: if a refactor made both helpers hit the same
    // endpoint, the equality assertions above would pass for the wrong reason.
    calls.length = 0;
    await dispatch("00");
    await requery("00");
    expect(seenUrls().some((u) => u.includes("wallet_other_banks"))).toBe(true);
    expect(seenUrls().some((u) => u.includes("wallet_requery"))).toBe(true);
  });
});

/**
 * The fix above makes ambiguous codes resolve *by TSQ*. That is only an
 * improvement if the TSQ can actually find the transaction — so the request
 * shape is part of the same defect, not a separate tidiness concern. A TSQ that
 * looks up the wrong day, or the wrong amount, returns "not found", which is
 * indistinguishable from "no such transfer" and leaves the customer debited.
 */
describe("§8 TSQ request shape — the lookup must be able to find the transfer", () => {
  it("dates a transaction by its West Africa Time calendar day, not UTC", async () => {
    const waas = await import("../psb-waas");
    /*
     * 00:30 WAT on 2 September is 23:30 UTC on 1 September. The UTC slice
     * returned "2026-09-01" and asked 9PSB about a day the transfer was not on.
     * Nigeria has no DST, so this is a pure off-by-one, and it silently affected
     * every transfer in the first hour of every day.
     */
    expect(waas.toPsbApiDate(new Date("2026-09-01T23:30:00.000Z"))).toBe("2026-09-02");
    // Mid-afternoon WAT is the same day either way — proves the shift is not blanket.
    expect(waas.toPsbApiDate(new Date("2026-09-02T14:00:00.000Z"))).toBe("2026-09-02");
    // The last instant of a WAT day must not roll forward.
    expect(waas.toPsbApiDate(new Date("2026-09-02T22:59:00.000Z"))).toBe("2026-09-02");
    // Year boundary: 00:30 WAT on 1 Jan is still the new year, not 31 Dec.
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

    /*
     * A fractional amount is omitted, NOT rounded. `amount` is a matching field:
     * rounding 100.5 to 100 asks about a transaction that does not exist and gets
     * a clean "not found". Omitting falls back to the transactionId-only TSQ that
     * 9PSB's own collection proves sufficient.
     */
    await transfers.getDisbursementStatus("PP-XFER-2", { amount: 100.5, accountNumber: "1100000001" });
    const body = lastBody("wallet_requery");
    expect(body).not.toHaveProperty("amount");
    expect(body.transactionId).toBe("PP-XFER-2");
  });

  it("always sends transactionId, even with no context at all", async () => {
    // The minimal body 9PSB's Postman collection uses. TSQ must never become
    // unavailable just because a caller only holds a reference.
    const transfers = await import("../psb-transfers");
    await transfers.getDisbursementStatus("PP-XFER-3");
    expect(lastBody("wallet_requery")).toEqual({ transactionId: "PP-XFER-3" });
  });
});

describe("the refund trigger is reachable only from a documented failure", () => {
  it("only ever produces FAILED for codes the document marks failed", async () => {
    /*
     * The property that actually protects the float, stated once over the whole
     * table rather than per-code: the set of codes we call FAILED must be a
     * SUBSET of the codes 9PSB call failed. A future addition to
     * mapDisbursementStatus that widens FAILED gets caught here even if nobody
     * remembers to add a case above.
     */
    const documentedFailures = new Set(
      RESPONSE_CODE_TABLE.filter((r) => r.outcome === "failed").map((r) => r.code),
    );
    const weCallFailed: string[] = [];
    for (const { code } of [...RESPONSE_CODE_TABLE, DELIBERATE_DIVERGENCE]) {
      if ((await dispatch(code)).status === "FAILED") weCallFailed.push(code);
    }
    expect(weCallFailed.length).toBeGreaterThan(0); // sanity: the check can fail
    for (const code of weCallFailed) {
      expect(documentedFailures.has(code)).toBe(true);
    }
  });
});
