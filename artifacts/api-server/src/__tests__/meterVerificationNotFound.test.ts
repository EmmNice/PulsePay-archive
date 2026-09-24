import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { isVasMalformedRequest, isVasDefinitiveFailure } = await import("../psb-vas.js");
const { psbMeterItemId } = await import("../psb-bills.js");

const SRC = join(import.meta.dirname, "..");

function vasError(code: string, message: string) {
  const e: any = new Error(message);
  e.providerResponseCode = code;
  return e;
}

describe("telling our own bad request apart from a bad meter number", () => {
  it("treats a missing mandatory field as OUR fault", () => {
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
    const badMeter = vasError("400", "Invalid Account number");
    expect(isVasMalformedRequest(badMeter)).toBe(false);
    expect(isVasDefinitiveFailure(badMeter)).toBe(true);

    expect(isVasMalformedRequest(vasError("400", "Biller Not Found"))).toBe(false);
    expect(isVasMalformedRequest(vasError("400", "Invalid ItemId for Biller"))).toBe(false);
  });

  it("only ever applies to a 400", () => {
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
    expect(verify).toMatch(/amount: intendedAmount\(opts\.amount\) \?\? IDENTITY_PROBE_AMOUNT/);
  });

  it("never reads an amount back out of the response", () => {
    const body = verify.slice(0, verify.indexOf("catch (err"));
    expect(body).toMatch(/validated\.customerName/);
    expect(body).toMatch(/validated\.otherField/);
    expect(body).not.toMatch(/validated\.amount/);
  });

  it("hands the lookup to the next provider when our request was malformed", () => {
    const malformed = verify.slice(verify.indexOf("isVasMalformedRequest"));
    expect(malformed.slice(0, 600)).toMatch(/status: "unsupported"/);
  });
});
