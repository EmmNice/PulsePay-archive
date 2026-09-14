/**
 * Never tell a customer their meter does not exist because WE built the request wrong.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported as "still not working with real number": the electricity screen said
 * **"We could not find this meter number. Check it before paying — money sent to the wrong one
 * cannot be recovered"** for a meter the provider validates perfectly.
 *
 * The chain that produced it:
 *
 *   1. the app sends `productKey: "IKEJA:prepaid"` and no `itemId` — a meter has no package to pick
 *   2. we call 9PSB `validate` with neither `itemId` nor `amount`
 *   3. 9PSB answer `400 "itemId is required | amount is required"`
 *   4. `400` is in `DEFINITIVE_FAILURE_CODES`, so it was read as `not_found`
 *   5. `not_found` is an ANSWER, so the chain stopped and the fallback provider was never asked
 *
 * Every step is defensible on its own, which is why it survived. The result is the worst kind of
 * wrong: an alarming, specific, false statement about the customer's own details, caused by two
 * fields we failed to send, on the screen where the warning is meant to stop them losing money.
 *
 * A `400` from this provider means two unrelated things — "Invalid Account number" is about the
 * customer, "itemId is required" is about us — and the difference is only in the message.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { isVasMalformedRequest, isVasDefinitiveFailure } = await import("../psb-vas.js");
const { psbMeterItemId } = await import("../psb-bills.js");

const SRC = join(import.meta.dirname, "..");

/** The shape `vasRequest` throws. */
function vasError(code: string, message: string) {
  const e: any = new Error(message);
  e.providerResponseCode = code;
  return e;
}

describe("telling our own bad request apart from a bad meter number", () => {
  it("treats a missing mandatory field as OUR fault", () => {
    // Verbatim messages 9PSB returned while this was broken.
    for (const message of [
      "itemId is required",
      "amount is required",
      "amount is required | itemId is required",
      "itemId is required | amount is required",
      "billerId is required",
      "Some required parameters are missing or invalid!",
    ]) {
      expect(isVasMalformedRequest(vasError("400", message)), message).toBe(true);
    }
  });

  it("does NOT swallow a genuine bad meter, which must still reach the customer", () => {
    /*
     * The counterpart risk. If this returned true for "Invalid Account number", a customer really
     * about to pay a stranger's meter would get no warning at all — a far worse failure than the one
     * being fixed.
     */
    const badMeter = vasError("400", "Invalid Account number");
    expect(isVasMalformedRequest(badMeter)).toBe(false);
    expect(isVasDefinitiveFailure(badMeter)).toBe(true);

    expect(isVasMalformedRequest(vasError("400", "Biller Not Found"))).toBe(false);
    expect(isVasMalformedRequest(vasError("400", "Invalid ItemId for Biller"))).toBe(false);
  });

  it("only ever applies to a 400", () => {
    // A credential or entitlement refusal is already handled as a provider fault, not as our request.
    expect(isVasMalformedRequest(vasError("401", "itemId is required"))).toBe(false);
    expect(isVasMalformedRequest(vasError("403", "amount is required"))).toBe(false);
    expect(isVasMalformedRequest(vasError("500", "amount is required"))).toBe(false);
    expect(isVasMalformedRequest(null)).toBe(false);
    expect(isVasMalformedRequest(new Error("amount is required"))).toBe(false);
  });
});

describe("the electricity vend type is derived, not demanded of the client", () => {
  it("maps the meter type in the product key to 9PSB's item", () => {
    expect(psbMeterItemId("IKEJA:prepaid")).toBe("VT01");
    expect(psbMeterItemId("IKEJA:postpaid")).toBe("VT02");
    expect(psbMeterItemId("EKO:PREPAID")).toBe("VT01");
  });

  it("is null rather than a guess when the key carries no type", () => {
    for (const key of ["IKEJA", "", "IKEJA:", "IKEJA:something-else"]) {
      expect(psbMeterItemId(key)).toBeNull();
    }
  });
});

describe("the verification request 9PSB will actually accept", () => {
  const SOURCE = readFileSync(join(SRC, "psb-bills.ts"), "utf8");
  const verify = SOURCE.slice(SOURCE.indexOf("export async function verifyBillerCustomer"));

  it("derives the itemId for electricity when the caller sent none", () => {
    expect(verify).toMatch(/psbMeterItemId\(opts\.productKey\)/);
  });

  it("sends an amount, because their validator refuses the lookup without one", () => {
    /*
     * This is the line that was deliberately absent, with a comment explaining that sending an amount
     * "would invite a figure that then looks like a quote". The instinct was right; the consequence
     * was that no meter could be identified at all. The echo is disarmed instead — see below.
     */
    expect(verify).toMatch(/amount: intendedAmount\(opts\.amount\) \?\? IDENTITY_PROBE_AMOUNT/);
  });

  it("never reads an amount back out of the response", () => {
    /*
     * The whole reason sending one was avoided. `validate` echoes it, and some billers return an
     * authoritative price — neither may become something a customer sees as a quote. Only the name and
     * the address are read.
     */
    const body = verify.slice(0, verify.indexOf("catch (err"));
    expect(body).toMatch(/validated\.customerName/);
    expect(body).toMatch(/validated\.otherField/);
    expect(body).not.toMatch(/validated\.amount/);
  });

  it("hands the lookup to the next provider when our request was malformed", () => {
    // `unsupported` means "I could not ask", which lets the chain continue. `not_found` would stop it.
    const malformed = verify.slice(verify.indexOf("isVasMalformedRequest"));
    expect(malformed.slice(0, 600)).toMatch(/status: "unsupported"/);
  });
});
