/**
 * A bank transfer carries the beneficiary's name, or it does not leave.
 *
 * ## The defect this exists to prevent (it was live, and it took money)
 *
 * `WalletToOtherBankParams.destinationAccountName` was optional and defaulted to
 * `""`. The external-transfer route never passed it. So EVERY external bank
 * transfer went out nameless, and 9PSB refused every one of them:
 *
 *     [Transfer] Disbursement error: name is required
 *     [Slow] POST /api/transfers/external took 1048ms (status 200)
 *
 * Read those two lines together — that is the whole shape of it. The wallet was
 * debited, the payout was refused, the route answered **200**, and the customer was
 * emailed "Transfer Initiated". ₦1,050 belonging to a real customer sat debited
 * behind a `pending` transfer that could never resolve: the reconciler correctly
 * refuses to refund a transfer it cannot prove failed, and 9PSB had no record of
 * `PP-XFER-3` to prove anything about, because the request was refused before their
 * transaction existed.
 *
 * The name was never missing. `POST /api/transfers/resolve-account` had returned it
 * 38 seconds earlier and the customer had confirmed it on the review screen. It was
 * simply not threaded into the disbursement, and an optional parameter with a
 * default meant nothing anywhere said so.
 *
 * ## SANDBOX VERIFIED — probed directly against 9PSB on 2026-09-09
 *
 * The fixtures below are that probe's actual responses, not invented shapes:
 *
 *   `name: ""`      → HTTP 400 {"status":"FAILED","message":"name is required"}
 *   `name: <real>`  → HTTP 200 {"status":"SUCCESS","responseCode":"00",
 *                               "message":"Approved by Financial Institution"}
 *   TSQ on the refused reference → HTTP 200 {"status":"FAILED",
 *       "message":"Transaction not found","data":{"responseCode":"43", …}}
 *   TSQ on the approved reference → HTTP 200 {"status":"SUCCESS", …"responseCode":"00"}
 *
 * The TSQ pair is what makes a refund provable rather than assumed, and it is why
 * the classification tests below are the most important ones in this file: FAILED is
 * the only status in this codebase that authorises money moving back, so a rule that
 * over-reaches pays a beneficiary AND refunds the customer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
// Set before importing psb-waas — it reads these at module load, and `psbWaasEnabled`
// gates every request, so a later assignment leaves every call throwing
// "credentials not configured" instead of exercising the real path.
process.env.PSB_BASE_URL ??= "https://sandbox.example.invalid";
process.env.PSB_WAAS_USERNAME ??= "test-user";
process.env.PSB_WAAS_PASSWORD ??= "test-pass";
process.env.PSB_WAAS_CLIENT_ID ??= "test-client";
process.env.PSB_WAAS_CLIENT_SECRET ??= "test-secret";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
const PSB_WAAS = fs.readFileSync(path.join(SRC, "psb-waas.ts"), "utf8");
const PSB_TRANSFERS = fs.readFileSync(path.join(SRC, "psb-transfers.ts"), "utf8");
const IPAYMENT = fs.readFileSync(path.join(SRC, "payment", "types", "IPaymentProvider.ts"), "utf8");

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

// ── The provider call, exercised for real with `fetch` stubbed ────────────────

type Reply = { httpStatus: number; body: unknown };

/** What the stub answers for the next non-auth call. Set per test. */
let reply: Reply = { httpStatus: 200, body: { status: "SUCCESS", responseCode: "00" } };
const calls: { url: string; body: any }[] = [];

const dispatchCalls = () => calls.filter((c) => c.url.includes("wallet_other_banks"));

beforeEach(() => {
  calls.length = 0;
  reply = { httpStatus: 200, body: { status: "SUCCESS", responseCode: "00" } };
  /*
   * Stub `fetch`, not the WAAS functions: the point is to prove the real call path
   * puts the name on the wire and classifies the real reply. Stubbing
   * `walletToOtherBank` would assert only that the test's own stub was returned,
   * and both halves of this defect lived on either side of that call.
   */
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (/authenticate|token/i.test(url)) {
      return new Response(JSON.stringify({ accessToken: "stub-token", expiresIn: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    let body: any;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = String(init?.body ?? "");
    }
    calls.push({ url, body });
    return new Response(JSON.stringify(reply.body), {
      status: reply.httpStatus,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const sendMoney = async (overrides: Record<string, unknown> = {}) => {
  const transfers = await import("../psb-transfers");
  return transfers.sendMoney({
    amount: 1_050,
    reference: "PP-XFER-3",
    narration: "PulsePay Transfer",
    destinationBankCode: "000014",
    destinationAccountNumber: "0123456789",
    destinationAccountName: "PULSEPAY/LORD XALLY",
    sourceAccountNumber: "1100000001",
    ...overrides,
  } as any);
};

describe("the dispatch puts the beneficiary name on the wire", () => {
  it("sends the name it was given, where 9PSB read it", async () => {
    await sendMoney();
    /*
     * The exact path matters. 9PSB read the beneficiary from
     * `customer.account.name`; a name sent anywhere else is the same failure with a
     * different symptom, so this asserts the location and not merely the presence
     * of the string somewhere in the payload.
     */
    expect(dispatchCalls()).toHaveLength(1);
    expect(dispatchCalls()[0]!.body?.customer?.account?.name).toBe("PULSEPAY/LORD XALLY");
  });

  it("trims the name rather than sending 9PSB whitespace", async () => {
    await sendMoney({ destinationAccountName: "  PULSEPAY/LORD XALLY  " });
    expect(dispatchCalls()[0]!.body?.customer?.account?.name).toBe("PULSEPAY/LORD XALLY");
  });

  it("refuses a nameless dispatch WITHOUT contacting the provider", async () => {
    /*
     * The refusal has to happen before the request, not as a reaction to 9PSB's 400.
     * If it were merely reactive there would be nothing to distinguish it from the
     * defect: the customer is already debited by the time this function is called,
     * so the only difference between a bug and a control is whether the failure is
     * self-describing.
     */
    await expect(sendMoney({ destinationAccountName: "   " })).rejects.toThrow(/name/i);
    expect(dispatchCalls(), "a nameless transfer was sent to 9PSB anyway").toHaveLength(0);
  });

  it("marks that refusal as provably pre-dispatch, so the debit can be returned", async () => {
    const waas = await import("../psb-waas");
    const err = await sendMoney({ destinationAccountName: "" }).catch((e) => e);
    expect(err.code).toBe("BENEFICIARY_NAME_REQUIRED");
    expect(waas.isRefusedBeforeDispatch(err)).toBe(true);
  });

  it("still reaches the provider when the name is present (the guard is not a wall)", async () => {
    const result = await sendMoney();
    expect(result.status).toBe("SUCCESS");
    expect(result.providerResponseCode).toBe("00");
  });
});

describe("the name cannot become optional again", () => {
  /*
   * Three declarations, because a single `?` in any one of them restores the
   * defect. The route was only ever the messenger — the reason nothing complained
   * is that every type in the chain said the name was optional.
   */
  it("WalletToOtherBankParams requires it", () => {
    const decl = PSB_WAAS.slice(
      PSB_WAAS.indexOf("export interface WalletToOtherBankParams {"),
      PSB_WAAS.indexOf("\n}", PSB_WAAS.indexOf("export interface WalletToOtherBankParams {")),
    );
    expect(decl).toMatch(/destinationAccountName:\s*string/);
    expect(decl).not.toMatch(/destinationAccountName\?/);
  });

  it("sendMoney requires it", () => {
    const decl = PSB_TRANSFERS.slice(
      PSB_TRANSFERS.indexOf("export async function sendMoney("),
      PSB_TRANSFERS.indexOf("}): Promise<DisbursementResult>"),
    );
    expect(decl).toMatch(/destinationAccountName:\s*string/);
    expect(decl).not.toMatch(/destinationAccountName\?/);
  });

  it("the provider-agnostic contract has somewhere to put it, and requires it", () => {
    /*
     * This one was worse than optional: `IPaymentProvider.disburseFunds` had no
     * beneficiary-name field at all. Any route adopting that seam would have
     * reproduced the outage exactly, with no way to pass the name even knowingly.
     */
    const decl = IPAYMENT.slice(
      IPAYMENT.indexOf("disburseFunds(params: {"),
      IPAYMENT.indexOf("}): Promise<DisbursementDTO>"),
    );
    expect(decl).toMatch(/destinationAccountName:\s*string/);
    expect(decl).not.toMatch(/destinationAccountName\?/);
  });

  it("no dispatch path defaults the name to an empty string", async () => {
    /*
     * `?? ""` is the exact expression that caused this. It reads as harmless
     * defensiveness, which is why it survived review — and comments are stripped
     * first so the docblocks explaining the rule cannot register as breaking it.
     */
    const live = codeOnly(PSB_WAAS);
    expect(live).not.toMatch(/destinationAccountName\s*\?\?\s*""/);
  });
});

// ── Classification: what is provable, and what is only likely ────────────────

describe("isRefusedBeforeDispatch draws the line money moves across", () => {
  const classify = async (err: unknown) => (await import("../psb-waas")).isRefusedBeforeDispatch(err);

  it("says yes to 9PSB's real validation refusal (HTTP 400, no responseCode)", async () => {
    // The probed shape, verbatim.
    expect(
      await classify(
        Object.assign(new Error("name is required"), {
          httpStatus: 400,
          raw: { status: "FAILED", message: "name is required" },
        }),
      ),
    ).toBe(true);
  });

  it("says no to a 4xx that CARRIES a response code", async () => {
    /*
     * The dangerous case. A coded response means the request entered 9PSB's
     * transaction flow, and the §1 table says 96/97/98/99 can still settle `00`.
     * Calling that "never dispatched" would authorise a reversal on a payout in
     * flight — the beneficiary paid and the customer refunded, from one debit.
     */
    expect(
      await classify(
        Object.assign(new Error("system malfunction"), {
          httpStatus: 400,
          raw: { status: "FAILED", responseCode: "96" },
        }),
      ),
    ).toBe(false);
  });

  it("says no to a nested response code, which is where 9PSB usually put it", async () => {
    expect(
      await classify(
        Object.assign(new Error("declined"), {
          httpStatus: 400,
          raw: { status: "FAILED", data: { responseCode: "05" } },
        }),
      ),
    ).toBe(false);
  });

  it("says no to a 5xx, a timeout and a socket error — all unknown outcomes", async () => {
    expect(await classify(Object.assign(new Error("bad gateway"), { httpStatus: 502, raw: {} }))).toBe(false);
    expect(await classify(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }))).toBe(false);
    expect(await classify(Object.assign(new Error("econnreset"), { code: "ECONNRESET" }))).toBe(false);
  });

  it("says no to things that are not errors at all", async () => {
    expect(await classify(undefined)).toBe(false);
    expect(await classify("name is required")).toBe(false);
  });
});

// ── The status query: a definitive answer must survive being received ────────

describe("a TSQ's answer is read, not thrown away", () => {
  const requery = async () => {
    const transfers = await import("../psb-transfers");
    return transfers.getDisbursementStatus("PP-XFER-3");
  };

  it("reads 'Transaction not found' (43) as FAILED", async () => {
    /*
     * This is the change that lets a stuck transfer resolve at all. 9PSB answer
     * HTTP 200 with a FAILED envelope, and `waasRequest` used to throw on it — so
     * the reconciler's `catch` treated the one answer that authorises a refund as
     * indistinguishable from a network blip, and `continue`d for ever. The customer
     * stayed debited because the definitive answer arrived as an exception.
     */
    reply = {
      httpStatus: 200,
      body: {
        status: "FAILED",
        message: "Transaction not found",
        data: { isSuccessful: false, responseCode: "43", status: "FAILED" },
      },
    };
    const result = await requery();
    expect(result.status).toBe("FAILED");
    expect(result.providerResponseCode).toBe("43");
    expect(result.providerMessage).toBe("Transaction not found");
  });

  it("still reads an approved transfer as SUCCESS", async () => {
    reply = {
      httpStatus: 200,
      body: {
        status: "SUCCESS",
        message: "Approved by Financial Institution",
        data: { isSuccessful: true, responseCode: "00", status: "SUCCESS" },
      },
    };
    expect((await requery()).status).toBe("SUCCESS");
  });

  it("reads a failure envelope with NO response code as PENDING, not FAILED", async () => {
    /*
     * `mapDisbursementStatus` classifies anything it does not recognise as FAILED,
     * which is right for a code from the §1 table and wrong for the ABSENCE of one:
     * an empty string would otherwise become an authorised reversal. A TSQ that
     * answered without a code has told us nothing, so it must be asked again.
     */
    reply = { httpStatus: 200, body: { status: "FAILED", message: "Service unavailable" } };
    expect((await requery()).status).toBe("PENDING");
  });

  it("still throws when the provider did not answer the question (HTTP 5xx)", async () => {
    /*
     * The mirror-image bug this must never become: reading a broken connection as
     * "the transfer failed" would refund payouts that had succeeded. Only an
     * HTTP 2xx counts as 9PSB answering.
     */
    reply = { httpStatus: 500, body: { status: "FAILED", message: "Internal Server Error" } };
    await expect(requery()).rejects.toThrow();
  });

  it("does not swallow failures on the OTHER waas endpoints", async () => {
    /*
     * `answerIncludesFailure` is opt-in for the status query alone. If it leaked to
     * the dispatch call, a refused payout would be read as a successful one.
     */
    reply = { httpStatus: 200, body: { status: "FAILED", message: "name is required" } };
    await expect(sendMoney()).rejects.toThrow(/name is required/);
    const requeryFlagSites = codeOnly(PSB_WAAS).match(/answerIncludesFailure:\s*true/g) ?? [];
    expect(requeryFlagSites).toHaveLength(1);
  });
});

// ── The route: refuse before the debit, and never overclaim after it ─────────

describe("POST /api/transfers/external", () => {
  const block = (() => {
    const start = ROUTES.indexOf('app.post("/api/transfers/external"');
    expect(start, "the external transfer route was not found").toBeGreaterThan(-1);
    const end = ROUTES.indexOf('app.get("/api/transfers/history"', start);
    expect(end, "could not find the end of the external transfer handler").toBeGreaterThan(start);
    return codeOnly(ROUTES.slice(start, end));
  })();

  it("passes the resolved account name to the disbursement", () => {
    const call = block.slice(block.indexOf("transfers.sendMoney({"));
    expect(call).toMatch(/destinationAccountName:\s*accountName/);
  });

  it("validates the beneficiary name BEFORE the wallet is debited", () => {
    /*
     * The requirement, stated as an ordering rather than as the presence of a check:
     * a validation that runs after the debit does not prevent a stuck debit, it just
     * describes one. `" "` is truthy, so the trim is what makes the check real.
     */
    const trimIdx = block.search(/const accountName = String\(req\.body\?\.accountName \?\? ""\)\.trim\(\)/);
    expect(trimIdx, "the beneficiary name is not trimmed in the handler").toBeGreaterThan(-1);

    const refusalIdx = block.indexOf("account name, and amount are required");
    expect(refusalIdx).toBeGreaterThan(trimIdx);

    for (const moneyMove of ["db.transaction(async (tx)", "update(wallets)", "transfers.sendMoney({"]) {
      const idx = block.indexOf(moneyMove);
      expect(idx, `${moneyMove} not found in the handler`).toBeGreaterThan(-1);
      expect(
        idx,
        `${moneyMove} runs before the beneficiary name is validated — a transfer can be debited and then refused`,
      ).toBeGreaterThan(refusalIdx);
    }
  });

  it("asks the provider what happened when a dispatch throws, instead of assuming", () => {
    const catchIdx = block.indexOf("catch (mErr: any)");
    expect(catchIdx).toBeGreaterThan(-1);
    const handler = block.slice(catchIdx, catchIdx + 3000);
    expect(handler).toContain("transfers.isRefusedBeforeDispatch(mErr)");
    expect(handler).toContain("transfers.getDisbursementStatus(");
    // Only a FAILED verdict may return the money. An unreachable or ambiguous TSQ leaves the
    // transfer pending for the reconciler; that is the whole point of asking.
    expect(handler).toMatch(/verdict\?\.status === "FAILED"/);
    /*
     * `autoReverseFailedTransfer`, where this used to assert `flagTransferForRefund`.
     *
     * The evidence on this path is two independent confirmations — the refusal shape says the
     * request was rejected at validation, and the TSQ says the provider has no transaction — so the
     * money is returned on the spot instead of being queued for a human. It had been queued, and the
     * queue's escalation is a `security_events` row that emails nobody, so the customer's wait had no
     * ceiling.
     */
    expect(handler).toContain("autoReverseFailedTransfer");
    expect(handler).not.toContain("flagTransferForRefund");
  });

  it("never credits the wallet directly on that path — one audited path still owns that", () => {
    /*
     * Unchanged in intent, and it is the guard that makes the automatic return acceptable.
     *
     * The route must not move money itself. `autoReverseFailedTransfer` composes
     * `flagTransferForRefund` + `approveTransferRefund`, so the reversal still happens inside the
     * single audited path with its unique index, its status guard and its exact-kobo snapshots — the
     * route just no longer stops at the flag. A route that reached for `update(wallets)` or called
     * `approveTransferRefund` itself would be a second, unaudited refund path, which is what this
     * codebase spent three PRs consolidating away from.
     */
    const catchIdx = block.indexOf("catch (mErr: any)");
    const handler = block.slice(catchIdx, catchIdx + 3000);
    expect(handler).not.toContain("approveTransferRefund");
    expect(handler).not.toMatch(/update\(wallets\)/);
    expect(handler).not.toMatch(/creditWallet/);
  });

  it("tells a human immediately, because flagging removes it from the reconciler's sweep", () => {
    /*
     * `flagTransferForRefund` sets the transfer to `failed`, and
     * `getStalePendingTransfers` only returns `pending` rows — so this path is the
     * last chance to notify. Without it the refund waits in a queue nobody has been
     * told about.
     */
    const catchIdx = block.indexOf("catch (mErr: any)");
    expect(block.slice(catchIdx, catchIdx + 3000)).toContain("notifyAdminsTransferNeedsRefund");
  });

  it("uses distinct HTTP and business outcomes for completed, pending, and failed transfers", () => {
    expect(block).toMatch(/status:\s*settled === "failed" \? 502 : settled === "pending" \? 202 : 200/);
    expect(block).toMatch(/success:\s*settled === "completed"/);
    expect(block).toContain('"pending_confirmation"');
    expect(block).toMatch(/settled === "pending" \? \{ accepted: true \}/);
  });

  it("persists the terminal 502 idempotency result so a retry cannot create another transfer", () => {
    const idempotencyCall = block.slice(
      block.indexOf("withIdempotency({"),
      block.indexOf("handler: async", block.indexOf("withIdempotency({")),
    );
    expect(idempotencyCall).toContain("persistStatuses: [502]");
  });

  it("does not email 'Transfer Initiated' for a transfer that was refused", () => {
    const emailIdx = block.indexOf("Initiated`");
    expect(emailIdx, "the initiated-transfer email was not found").toBeGreaterThan(-1);
    const guard = block.lastIndexOf("if (user?.email", emailIdx);
    expect(block.slice(guard, emailIdx)).toContain('settled !== "failed"');
  });
});

describe("the refusal message survives the clients that render it", () => {
  /**
   * The sentence the customer actually reads, reassembled from the route's source.
   *
   * This is a cross-layer budget, not a style rule. `toUserMessage` on BOTH clients
   * throws away a server message longer than 180 characters and substitutes a generic
   * fallback — so a carefully worded refusal that grows by one word stops being shown
   * at all, on every device, with nothing failing anywhere. The first draft of this
   * message was 176 characters.
   */
  const MESSAGE_BUDGET = 180;

  const refusalMessage = (() => {
    const at = ROUTES.indexOf('"The receiving bank refused this transfer');
    expect(at, "the refusal message was not found in the route").toBeGreaterThan(-1);
    // Reassemble the concatenated string literals.
    const tail = ROUTES.slice(at, ROUTES.indexOf("\n", ROUTES.indexOf('to your balance."', at)));
    return (tail.match(/"([^"]*)"/g) ?? []).map((s) => s.slice(1, -1)).join("");
  })();

  it("is within the budget both clients enforce", () => {
    expect(refusalMessage.length).toBeLessThanOrEqual(MESSAGE_BUDGET);
  });

  it("has real headroom, not four characters of luck", () => {
    /*
     * A message at 179 characters passes the test above and is still one edit from
     * disappearing. The margin is the point.
     */
    expect(refusalMessage.length).toBeLessThanOrEqual(MESSAGE_BUDGET - 40);
  });

  it("still says the two things that matter", () => {
    // What happened, and where the money is. No timeframe, and no job for the customer.
    expect(refusalMessage).toMatch(/refused/i);
    expect(refusalMessage).toMatch(/no money has left/i);
    expect(refusalMessage).toMatch(/returning the amount/i);
  });

  it("names no provider, per the vendor-names rule", () => {
    expect(refusalMessage).not.toMatch(/9psb|swerv|vtpass|flutterwave/i);
  });

  it("is pinned against the clients' actual limit, so the budget cannot drift", () => {
    /*
     * Read from the clients rather than trusted from memory: if either of them
     * tightens the cap, this fails here instead of in a customer's hands.
     */
    // `SRC/../..` is `artifacts/`, matching the convention in biller-catalogue.test.ts.
    for (const rel of [
      ["pulsepay-mobile", "lib", "errors.ts"],
      ["pulsepay-web", "src", "lib", "errors.ts"],
    ]) {
      const clientPath = path.join(SRC, "..", "..", ...rel);
      expect(fs.existsSync(clientPath), `${clientPath} does not exist`).toBe(true);
      const client = fs.readFileSync(clientPath, "utf8");
      const cap = client.match(/message\.length\s*>\s*(\d+)/);
      expect(cap, `no message-length cap found in ${clientPath}`).not.toBeNull();
      expect(
        Number(cap![1]),
        `${rel.join("/")} caps messages shorter than this route's copy`,
      ).toBeGreaterThanOrEqual(refusalMessage.length);
    }
  });
});

describe("the reconciler hands the approver the provider's own words", () => {
  const block = (() => {
    const start = ROUTES.indexOf("function startTransferReconciliation()");
    expect(start).toBeGreaterThan(-1);
    return codeOnly(ROUTES.slice(start, start + 6000));
  })();

  it("puts the response code and message into the refund reason", () => {
    /*
     * The approver decides whether to hand money back. "Provider reported the
     * transfer failed" is our interpretation; "responseCode 43: Transaction not
     * found" is the evidence, and it separates "9PSB never had this" from "9PSB
     * tried and it was declined".
     */
    expect(block).toMatch(/providerResponseCode/);
    /*
     * The evidence now travels on an automatic return rather than into an approver's queue, so the
     * reason string matters MORE than it did, not less: it is the only account of why money moved
     * with no human involved. Asserted on the call that actually returns the money.
     */
    expect(block).toContain("autoReverseFailedTransfer(");
    expect(block).toMatch(/The provider reported the transfer failed\.\$\{providerEvidence\}/);
  });

  it("keeps exactly one wording for 'a refund needs your decision'", () => {
    /*
     * Two paths flag refunds — the send-time provider refusal and this reconciler.
     * Two copies of this notice is how one of them eventually stops mentioning that
     * no money moves until an admin approves, which is the sentence that stops an
     * approver assuming the customer has already been made whole.
     *
     * The anchor used to be the email subject `Refund approval needed`. That notice
     * is no longer an email: staff alerts of this kind now go to `security_events`
     * and are read in the admin panel, because a five-minute cron re-detecting a
     * condition that persists for days sent ~32 emails per admin per stuck transfer
     * and consumed most of a shared sending quota. So the assertion follows the copy
     * to where it now lives rather than being deleted with the subject line.
     *
     * The single-source property is stronger than it was: both call sites go through
     * one `notifyAdminsTransferNeedsRefund`, so this is now pinning that there is one
     * function and one sentence, not two hand-kept-identical strings.
     */
    const code = codeOnly(ROUTES);
    const guarantee = code.match(/No money moves until an admin approves\./g) ?? [];
    expect(guarantee, "the approval guarantee must be written exactly once").toHaveLength(1);

    const notifier = code.match(/async function notifyAdminsTransferNeedsRefund\(/g) ?? [];
    expect(notifier, "one notifier, or the copy can drift again").toHaveLength(1);

    // And both flagging paths must reach it, or "exactly one wording" is true by omission.
    const calls = code.match(/notifyAdminsTransferNeedsRefund\(/g) ?? [];
    expect(calls.length, "declaration plus both call sites").toBe(3);

    // It has to be the panel it routes to, not a channel nobody reads.
    const fn = code.slice(
      code.indexOf("async function notifyAdminsTransferNeedsRefund("),
      code.indexOf("function formatAmount("),
    );
    expect(fn).toContain('logSecurityEvent("transfer_refund_awaiting_approval"');
    expect(fn, "sendEmail here is what caused the flood").not.toContain("sendEmail");
  });
});
