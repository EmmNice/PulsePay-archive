/**
 * VTpass reply classification, and the request id.
 * ─────────────────────────────────────────────────────────────────────────────
 * Every assertion here is a money-safety rule. The two ways this integration can lose money are
 * both classification mistakes:
 *
 *   reading an indeterminate answer as FAILURE → refund a top-up that was delivered
 *   reading an indeterminate answer as RETRYABLE → pay for the same top-up twice
 *
 * So each documented response code is pinned to a verdict individually. A future edit that
 * reclassifies one has to change a test that says, in words, what that code means.
 */
import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  classifyVtpass,
  costOf,
  isVtpassRequestId,
  lagosStamp,
  transactionStatusOf,
  vtpassRequestId,
} = await import("../vtpass");

const reply = (code: string | null, status?: string, extra: Record<string, unknown> = {}) => ({
  httpStatus: 200,
  envelope: {
    ...(code === null ? {} : { code }),
    content: status || Object.keys(extra).length ? { transactions: { ...(status ? { status } : {}), ...extra } } : undefined,
  },
});

const verdictOf = (code: string | null, status?: string) => classifyVtpass(reply(code, status)).verdict;

describe("code 000 is not success on its own", () => {
  it("is DELIVERED only when the nested status says delivered", () => {
    /*
     * The single most dangerous misreading available. VTpass documents `000` as "TRANSACTION
     * PROCESSED — check content.transactions.status", and that status can be `initiated`,
     * `pending` or `delivered`. Treating the code as success would mark every pending top-up
     * complete and email the customer a receipt for airtime that had not arrived.
     */
    expect(verdictOf("000", "delivered")).toBe("DELIVERED");
  });

  it("is INDETERMINATE when the nested status is pending or initiated", () => {
    expect(verdictOf("000", "pending")).toBe("INDETERMINATE");
    expect(verdictOf("000", "initiated")).toBe("INDETERMINATE");
  });

  it("is INDETERMINATE when there is no nested status at all", () => {
    // An envelope we cannot fully read must not resolve to either extreme.
    expect(verdictOf("000")).toBe("INDETERMINATE");
  });

  it("is INDETERMINATE for a status nobody has documented", () => {
    expect(verdictOf("000", "quantum")).toBe("INDETERMINATE");
  });

  it("is FAILED when the nested status itself states failure", () => {
    expect(verdictOf("000", "failed")).toBe("FAILED");
    expect(verdictOf("000", "reversed")).toBe("FAILED");
  });

  it("reads the status case- and whitespace-insensitively", () => {
    expect(classifyVtpass({ httpStatus: 200, envelope: { code: "000", content: { transactions: { status: " Delivered " } } } }).verdict)
      .toBe("DELIVERED");
  });
});

describe("the four codes the brief named must never look like failure", () => {
  /*
   * Each of these would cost real money if read as a failure, and the reasons differ:
   *
   *   099 the vend is still in flight
   *   014 VTpass's OWN duplicate guard — it means a request with this id was already ACCEPTED
   *   019 VTpass refusing a repeat of the same service within 30 seconds
   *   089 our previous request is still being processed
   *
   * 014 and 019 are the sharpest: they are evidence that a purchase probably happened.
   */
  it.each([
    ["099", "transaction is processing"],
    ["014", "request id already exists — a previous attempt was accepted"],
    ["019", "likely duplicate within 30 seconds"],
    ["089", "previous request still processing"],
  ])("code %s is INDETERMINATE (%s)", (code) => {
    expect(verdictOf(code)).toBe("INDETERMINATE");
  });

  it("and none of them is treated as retryable-with-a-new-id either", () => {
    // INDETERMINATE is neither FAILED nor NO_ATTEMPT — the two verdicts that permit action.
    for (const code of ["099", "014", "019", "089"]) {
      expect(verdictOf(code)).not.toBe("FAILED");
      expect(verdictOf(code)).not.toBe("NO_ATTEMPT");
    }
  });
});

describe("codes where the provider states a verdict are safe to refund", () => {
  it.each([
    ["016", "transaction failed"],
    ["091", "not processed — the doc says you will not be charged"],
    ["040", "reversed to our wallet"],
    ["013", "below minimum amount"],
    ["017", "above maximum amount"],
    ["031", "below minimum quantity"],
    ["032", "above maximum quantity"],
  ])("code %s is FAILED (%s)", (code) => {
    expect(verdictOf(code)).toBe("FAILED");
  });
});

describe("codes where the request was rejected before any vend permit a fallback", () => {
  /*
   * NO_ATTEMPT is what licenses `runProviderChain` to try the next provider, so each entry is a
   * claim that nothing was vended. 018 is the operationally important one: VTpass is prepaid, and
   * an empty float must hand the customer to Flutterwave rather than fail their top-up.
   */
  it.each([
    ["010", "variation code does not exist — our map is wrong"],
    ["011", "invalid arguments — our payload is wrong"],
    ["012", "product does not exist"],
    ["018", "LOW WALLET BALANCE — VTpass could not fund the vend"],
    ["021", "account locked"],
    ["022", "account suspended"],
    ["023", "API access not enabled"],
    ["024", "account inactive"],
    ["027", "IP not whitelisted"],
    ["028", "product not whitelisted"],
    ["034", "service suspended"],
    ["035", "service inactive"],
    ["085", "improper request id — rejected on validation"],
    ["087", "invalid credentials"],
  ])("code %s is NO_ATTEMPT (%s)", (code) => {
    expect(verdictOf(code)).toBe("NO_ATTEMPT");
  });

  it("treats an unauthorised HTTP status with no code as nothing-attempted", () => {
    expect(classifyVtpass({ httpStatus: 401, envelope: {} }).verdict).toBe("NO_ATTEMPT");
    expect(classifyVtpass({ httpStatus: 403, envelope: {} }).verdict).toBe("NO_ATTEMPT");
  });
});

describe("anything unrecognised defaults to not touching the money", () => {
  it("is INDETERMINATE for an unknown code", () => {
    expect(verdictOf("777")).toBe("INDETERMINATE");
  });

  it("is INDETERMINATE for a missing code", () => {
    expect(verdictOf(null)).toBe("INDETERMINATE");
  });

  it("is INDETERMINATE for an empty or unparseable envelope", () => {
    // The sandbox has a magic phone number for exactly this ("Unexpected Response").
    expect(classifyVtpass({ httpStatus: 200, envelope: {} }).verdict).toBe("INDETERMINATE");
    expect(classifyVtpass({ httpStatus: 500, envelope: undefined }).verdict).toBe("INDETERMINATE");
    expect(classifyVtpass({ httpStatus: 200, envelope: "<html>oops</html>" }).verdict).toBe("INDETERMINATE");
  });

  it("treats 015 INVALID REQUEST ID as indeterminate, not as never-happened", () => {
    /*
     * On a requery this means VTpass has no record of the reference. Because the reference is
     * written BEFORE the call, that genuinely can mean the request never arrived — but it can
     * equally mean their records lag. Not provable, so not auto-refunded; the reconciler ages it
     * under the same deadline policy as any other unconfirmed vend.
     */
    expect(verdictOf("015")).toBe("INDETERMINATE");
  });

  it("treats 030 BILLER NOT REACHABLE as indeterminate", () => {
    // VTpass could not reach the biller, but does not say whether it had already committed.
    expect(verdictOf("030")).toBe("INDETERMINATE");
  });

  it("gives every verdict a human reason, so a log line explains itself", () => {
    for (const code of ["000", "016", "018", "099", "777"]) {
      expect(classifyVtpass(reply(code)).reason.length).toBeGreaterThan(8);
    }
  });
});

describe("the request id satisfies VTpass's rule", () => {
  const AT = new Date("2026-09-05T09:30:00Z"); // 10:30 in Lagos (UTC+1, no DST)

  it("starts with 12 digits of Lagos date and time", () => {
    expect(lagosStamp(AT)).toBe("202609051030");
    expect(vtpassRequestId("airtime", 42, AT)).toMatch(/^202609051030/);
  });

  it("is at least 12 characters and numeric for the first 12", () => {
    const id = vtpassRequestId("data", 7, AT);
    expect(id.length).toBeGreaterThanOrEqual(12);
    expect(id.slice(0, 12)).toMatch(/^\d{12}$/);
  });

  it("converts UTC to Lagos rather than assuming they are the same", () => {
    /*
     * 23:30 UTC is 00:30 the NEXT day in Lagos. Getting this wrong yields yesterday's date and
     * every vend is refused with code 085 — and only after midnight UTC, which is the worst kind
     * of bug to find in production.
     */
    expect(lagosStamp(new Date("2026-09-05T23:30:00Z"))).toBe("202609060030");
  });

  it("renders Lagos midnight as 00, never 24", () => {
    expect(lagosStamp(new Date("2026-09-05T23:00:00Z"))).toBe("202609060000");
  });

  it("carries our marker and the transaction id, because it cannot be recomputed", () => {
    /*
     * `9P…` and `FW…` put the provider prefix first. VTpass insists the first 12 characters be
     * numeric, so ours lives in the suffix — and it has to be there, because this is the only
     * copy of the reference that will ever exist for the row.
     */
    expect(vtpassRequestId("airtime", 42, AT)).toBe("202609051030VTA0000000042");
    expect(vtpassRequestId("data", 42, AT)).toBe("202609051030VTD0000000042");
  });

  it("authenticates the balance check with the SECRET key, not the public one", async () => {
    /*
     * Found by running against their real sandbox, not by reading the docs.
     *
     * Their authentication page says GET takes `public-key`. `/api/balance` does not honour that: with
     * `public-key` it answers a bare `"Invalid Credentials."` string from middleware, and WITHOUT it
     * a proper `{"code":"087"}` envelope from the application layer. The envelope means the request
     * was actually considered; the bare string means it was refused before that.
     *
     * So the documented rule would have left this call failing permanently even once the credentials
     * are valid — and this is the balance readiness alarms on for an empty prepaid wallet, so a
     * permanently-broken version would have hidden the one thing it exists to report.
     */
    const src = (await import("node:fs")).readFileSync(
      (await import("node:path")).join(import.meta.dirname, "..", "vtpass.ts"),
      "utf8",
    );
    const fn = src.slice(src.indexOf("export async function walletBalance"));
    expect(fn.slice(0, fn.indexOf("\n}"))).toContain('"POST_AUTH_GET"');
    // And the header rule must actually send the secret key for that mode.
    expect(src).toContain("const usesSecret = method === \"POST\" || method === \"POST_AUTH_GET\";");
  });

  it("does not send a JSON content-type on a credential-only GET", () => {
    // A GET with `Content-Type: application/json` and no body is malformed, and some gateways
    // reject it outright — which would look like an auth failure and send somebody hunting for keys.
    const src = require("node:fs").readFileSync(
      require("node:path").join(import.meta.dirname, "..", "vtpass.ts"),
      "utf8",
    );
    expect(src).toContain('...(method === "POST" ? { "Content-Type": "application/json" } : {})');
  });

  it("recognises its own references and rejects the other providers'", () => {
    expect(isVtpassRequestId("202609051030VTA0000000042")).toBe(true);
    expect(isVtpassRequestId("9PA000000000000042")).toBe(false);
    expect(isVtpassRequestId("FWA42")).toBe(false);
    expect(isVtpassRequestId("REFUND-42")).toBe(false);
    expect(isVtpassRequestId(null)).toBe(false);
    expect(isVtpassRequestId("")).toBe(false);
  });

  it("distinguishes airtime from data, so a reference names its own product", () => {
    expect(vtpassRequestId("airtime", 1, AT)).not.toBe(vtpassRequestId("data", 1, AT));
  });
});

describe("the real cost is read from the provider's own numbers", () => {
  /** The sandbox's documented MTN airtime reply: ₦20 face, 3.5%, ₦19.30 charged. */
  const airtime = {
    content: {
      transactions: {
        amount: "20",
        commission: 0.7000000000000001,
        total_amount: 19.3,
        commission_details: { rate: "3.50", rate_type: "percent" },
      },
    },
  };

  it("extracts face value, commission and what we were actually charged", () => {
    const cost = costOf(airtime)!;
    expect(cost.faceValue).toBe(20);
    expect(cost.totalCharged).toBe(19.3);
    expect(cost.commission).toBeCloseTo(0.7, 5);
    expect(cost.rate).toBe("3.50");
  });

  it("parses the numbers whether they arrive as strings or numbers", () => {
    // `pay` returns amount as a string and requery as a number, for the same transaction.
    const asNumbers = { content: { transactions: { amount: 100, commission: 4, total_amount: 96 } } };
    expect(costOf(asNumbers)!.faceValue).toBe(100);
    expect(costOf(asNumbers)!.totalCharged).toBe(96);
  });

  it("returns null rather than a guess when total_amount is absent", () => {
    /*
     * `total_amount` is the only genuine wholesale figure in the pipeline. Without it there is no
     * cost fact to record, and an invented one would look authoritative in the revenue table.
     */
    expect(costOf({ content: { transactions: { amount: "20", commission: 0.7 } } })).toBeNull();
    expect(costOf({ content: {} })).toBeNull();
    expect(costOf({})).toBeNull();
    expect(costOf(null)).toBeNull();
  });

  it("defaults a missing commission to zero rather than dropping the row", () => {
    // The charge is the fact that matters; a missing commission is worth nothing, not unknown.
    const cost = costOf({ content: { transactions: { amount: "20", total_amount: 20 } } })!;
    expect(cost.commission).toBe(0);
    expect(cost.totalCharged).toBe(20);
  });

  it("reads the transaction status helper independently", () => {
    expect(transactionStatusOf({ content: { transactions: { status: "delivered" } } })).toBe("delivered");
    expect(transactionStatusOf({})).toBeNull();
  });
});
