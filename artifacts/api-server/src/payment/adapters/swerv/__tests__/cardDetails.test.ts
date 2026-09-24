import { describe, it, expect } from "vitest";
import { createCipheriv } from "node:crypto";
import {
  SwervCardDetailsError,
  decryptCardDetails,
  describeDecryptFailure,
  maskPan,
  redactCardDetails,
  splitExpiry,
} from "../cardDetails.js";

const BUSINESS_ID = "bus_mviuNSMKi74vTY8yvfP6nQ";

const PAN = "5412750112345678";
const CVV = "123";

function encryptAsSwerv(payload: unknown, businessId = BUSINESS_ID): string {
  const key = Buffer.from(businessId.slice(-16), "utf8");
  const iv = Buffer.from(businessId.slice(0, 16), "utf8");
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]).toString("base64");
}

describe("decrypting a well-formed envelope", () => {
  it("recovers the PAN, CVV and expiry", () => {
    const envelope = encryptAsSwerv({
      card_number: PAN,
      cvv: CVV,
      expiry: "12/28",
      name_on_card: "JANE DOE",
    });

    const secrets = decryptCardDetails(envelope, BUSINESS_ID);

    expect(secrets.pan).toBe(PAN);
    expect(secrets.cvv).toBe(CVV);
    expect(secrets.expiryMonth).toBe("12");
    expect(secrets.expiryYear).toBe("2028");
    expect(secrets.nameOnCard).toBe("JANE DOE");
  });

  it("accepts a hex-encoded envelope as well as base64", () => {
    const key = Buffer.from(BUSINESS_ID.slice(-16), "utf8");
    const iv = Buffer.from(BUSINESS_ID.slice(0, 16), "utf8");
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const hex = Buffer.concat([
      cipher.update(JSON.stringify({ card_number: PAN, cvv: CVV }), "utf8"),
      cipher.final(),
    ]).toString("hex");

    const secrets = decryptCardDetails(hex, BUSINESS_ID);
    expect(secrets.pan).toBe(PAN);
  });

  it("strips separators from a spaced PAN", () => {
    const envelope = encryptAsSwerv({ card_number: "5412 7501 1234 5678", cvv: CVV });
    expect(decryptCardDetails(envelope, BUSINESS_ID).pan).toBe(PAN);
  });

  it("prefers explicit month/year fields over a combined expiry string", () => {
    const envelope = encryptAsSwerv({
      card_number: PAN,
      expiry: "01/30",
      expiry_month: "7",
      expiry_year: "2029",
    });
    const secrets = decryptCardDetails(envelope, BUSINESS_ID);
    expect(secrets.expiryMonth).toBe("07");
    expect(secrets.expiryYear).toBe("2029");
  });

  it.each([
    ["cardNumber", "cvv2"],
    ["pan", "card_cvv"],
    ["number", "security_code"],
  ])("tolerates the %o / %o field spellings", (panKey, cvvKey) => {
    const envelope = encryptAsSwerv({ [panKey]: PAN, [cvvKey]: CVV });
    const secrets = decryptCardDetails(envelope, BUSINESS_ID);
    expect(secrets.pan).toBe(PAN);
    expect(secrets.cvv).toBe(CVV);
  });
});

describe("failing closed", () => {
  it("refuses an empty business id rather than padding one", () => {
    const envelope = encryptAsSwerv({ card_number: PAN });
    expect(() => decryptCardDetails(envelope, "")).toThrow(SwervCardDetailsError);
    try {
      decryptCardDetails(envelope, "");
    } catch (e) {
      expect((e as SwervCardDetailsError).reason).toBe("no_business_id");
    }
  });

  it("refuses a business id shorter than 16 characters", () => {
    const envelope = encryptAsSwerv({ card_number: PAN });
    try {
      decryptCardDetails(envelope, "bus_short");
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as SwervCardDetailsError).reason).toBe("business_id_too_short");
    }
  });

  it("refuses a non-ASCII business id whose 16 characters are not 16 bytes", () => {
    try {
      decryptCardDetails(encryptAsSwerv({ card_number: PAN }), "bus_café_ÿÿÿÿÿÿÿÿÿÿ");
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as SwervCardDetailsError).reason).toBe("business_id_too_short");
    }
  });

  it("reports a wrong business id as a decrypt failure, not as empty details", () => {
    const envelope = encryptAsSwerv({ card_number: PAN }, BUSINESS_ID);
    try {
      decryptCardDetails(envelope, "bus_COMPLETELYdifferent99");
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as SwervCardDetailsError).reason).toBe("decrypt_failed");
    }
  });

  it("rejects an empty ciphertext", () => {
    try {
      decryptCardDetails("   ", BUSINESS_ID);
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as SwervCardDetailsError).reason).toBe("empty_ciphertext");
    }
  });

  it("rejects a payload that decrypts to something that is not JSON", () => {
    const key = Buffer.from(BUSINESS_ID.slice(-16), "utf8");
    const iv = Buffer.from(BUSINESS_ID.slice(0, 16), "utf8");
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const notJson = Buffer.concat([
      cipher.update("this is not json", "utf8"),
      cipher.final(),
    ]).toString("base64");

    try {
      decryptCardDetails(notJson, BUSINESS_ID);
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as SwervCardDetailsError).reason).toBe("not_json");
    }
  });

  it("rejects a JSON object with no card fields, naming the keys it did see", () => {
    const envelope = encryptAsSwerv({ something_else: "x", another: 1 });
    try {
      decryptCardDetails(envelope, BUSINESS_ID);
      throw new Error("should have thrown");
    } catch (e) {
      const err = e as SwervCardDetailsError;
      expect(err.reason).toBe("no_recognised_fields");
      expect(err.message).toContain("something_else");
    }
  });
});

describe("no secret ever escapes through an error", () => {
  it("keeps the PAN and CVV out of every failure message", () => {
    const cases: Array<() => unknown> = [
      () => decryptCardDetails(encryptAsSwerv({ card_number: PAN, cvv: CVV }), "bus_wrongKEY1234567890"),
      () => decryptCardDetails(encryptAsSwerv({ card_number: PAN, cvv: CVV }), "short"),
      () => decryptCardDetails("!!!not-base64-or-hex!!!", BUSINESS_ID),
    ];

    for (const run of cases) {
      try {
        run();
      } catch (e) {
        const text = `${(e as Error).message}\n${(e as Error).stack ?? ""}`;
        expect(text).not.toContain(PAN);
        expect(text).not.toContain(CVV);
      }
    }
  });

  it("describeDecryptFailure reports a reason and never the ciphertext", () => {
    const envelope = encryptAsSwerv({ card_number: PAN });
    try {
      decryptCardDetails(envelope, "bus_wrongKEY1234567890");
    } catch (e) {
      const described = describeDecryptFailure(e);
      expect(described).toContain("decrypt_failed");
      expect(described).not.toContain(envelope);
      expect(described).not.toContain(PAN);
    }
  });

  it("reduces an unexpected throw to its class name", () => {
    expect(describeDecryptFailure(new RangeError("boom"))).toBe("unexpected RangeError");
    expect(describeDecryptFailure("a string")).toBe("unexpected non-error throw");
  });
});

describe("redaction helpers", () => {
  it("redactCardDetails reports presence and last four only", () => {
    const redacted = redactCardDetails({ pan: PAN, cvv: CVV, expiryMonth: "12", expiryYear: "2028" });
    expect(redacted).toEqual({ hasPan: true, last4: "5678", hasCvv: true, hasExpiry: true });
    expect(JSON.stringify(redacted)).not.toContain(PAN);
    expect(JSON.stringify(redacted)).not.toContain(CVV);
  });

  it("maskPan produces PulsePay's display format", () => {
    expect(maskPan(PAN)).toBe("•••• •••• •••• 5678");
    expect(maskPan("5412 7501 1234 5678")).toBe("•••• •••• •••• 5678");
  });

  it("maskPan returns nothing rather than a misleading mask for unusable input", () => {
    expect(maskPan(undefined)).toBeUndefined();
    expect(maskPan("12")).toBeUndefined();
    expect(maskPan("")).toBeUndefined();
  });
});

describe("splitExpiry", () => {
  it.each([
    ["12/28", "12", "2028"],
    ["1/30", "01", "2030"],
    ["12/2028", "12", "2028"],
    ["2028-12-01", "12", "2028"],
    ["2029-07", "07", "2029"],
    ["1228", "12", "2028"],
    ["12-28", "12", "2028"],
    ["12 28", "12", "2028"],
  ])("parses %o", (input, month, year) => {
    expect(splitExpiry(input)).toEqual({ expiryMonth: month, expiryYear: year });
  });

  it("returns nothing for a shape it does not recognise, rather than guessing", () => {
    for (const bad of ["", "December 2028", "next year", "12/28/2028", undefined]) {
      expect(splitExpiry(bad as string | undefined)).toBeUndefined();
    }
  });
});

describe("interoperability with Swerv, proven against ciphertext we did not produce", () => {
  const REAL_BUSINESS_ID = "bsn_bRExxYoM6NwPq5BRKkc9";
  const REAL_ENVELOPE =
    "NPkRSUmNFC2kNQM8vjJ+rMJN0NRI2je67sHwAyvi2qJxUJqSjRbaS/199iLfomcNmUiw5x3LIAnb" +
    "fncYqVwJJYuEBUB+IRrm0wKcKAa50BYeEeqy9uYb3byelX6BVwy9";

  it("opens a REAL envelope from Swerv", () => {
    const secrets = decryptCardDetails(REAL_ENVELOPE, REAL_BUSINESS_ID);
    expect(secrets.pan).toBe("5555552516384714");
    expect(secrets.cvv).toBe("089");
    expect(secrets.expiryMonth).toBe("03");
    expect(secrets.expiryYear).toBe("2027");
  });

  it("is a Mastercard PAN, which is the network that card was issued on", () => {
    const { pan } = decryptCardDetails(REAL_ENVELOPE, REAL_BUSINESS_ID);
    expect(pan?.startsWith("5")).toBe(true);
  });

  it("does NOT open with the key and IV the other way round", () => {
    const reversed = REAL_BUSINESS_ID.slice(-16) + REAL_BUSINESS_ID.slice(0, 16);
    expect(() => decryptCardDetails(REAL_ENVELOPE, reversed)).toThrow(SwervCardDetailsError);
  });

  it("accepts a 24-character business id, which is the real length", () => {
    expect(REAL_BUSINESS_ID).toHaveLength(24);
    expect(() => decryptCardDetails(REAL_ENVELOPE, REAL_BUSINESS_ID)).not.toThrow();
  });
});
