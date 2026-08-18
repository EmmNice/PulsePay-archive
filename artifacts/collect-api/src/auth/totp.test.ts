import { describe, expect, it } from "vitest";
import { Base32Error, base32Decode, base32Encode } from "./base32.js";
import { generateTotpSecret, otpauthUri, totpCode, verifyTotp } from "./totp.js";

describe("base32 (RFC 4648)", () => {
  it("matches the RFC 4648 §10 test vectors", () => {
    // Padding is omitted, so the expected values are the RFC's with '=' removed.
    const vectors: [string, string][] = [
      ["f", "MY"],
      ["fo", "MZXQ"],
      ["foo", "MZXW6"],
      ["foob", "MZXW6YQ"],
      ["fooba", "MZXW6YTB"],
      ["foobar", "MZXW6YTBOI"],
    ];
    for (const [plain, encoded] of vectors) {
      expect(base32Encode(Buffer.from(plain, "utf8")), plain).toBe(encoded);
      expect(base32Decode(encoded).toString("utf8"), encoded).toBe(plain);
    }
  });

  it("round-trips arbitrary bytes", () => {
    for (let length = 1; length <= 40; length++) {
      const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 37) % 256));
      expect(base32Decode(base32Encode(bytes)).subarray(0, length)).toEqual(bytes);
    }
  });

  it("accepts the spaces and padding authenticator apps display", () => {
    // A user typing a secret by hand will include the grouping spaces, and
    // rejecting that would be a pointless failure.
    expect(base32Decode("MZXW 6YTB OI").toString("utf8")).toBe("foobar");
    expect(base32Decode("mzxw6ytboi").toString("utf8")).toBe("foobar");
    expect(base32Decode("MZXW6YTBOI======").toString("utf8")).toBe("foobar");
  });

  it("rejects invalid characters and empty input", () => {
    expect(() => base32Decode("MZXW6YTB0I")).toThrow(Base32Error); // 0 is not in the alphabet
    expect(() => base32Decode("!!!")).toThrow(Base32Error);
    expect(() => base32Decode("")).toThrow(Base32Error);
  });
});

describe("TOTP against the RFC 6238 test vectors", () => {
  /*
   * These are the official vectors from RFC 6238 Appendix B. The seed is the
   * ASCII string "12345678901234567890", and the published codes are 8 digits.
   *
   * Asserting against them is the point of implementing this rather than taking a
   * dependency: it is direct evidence that the exact code running in production
   * is correct, including the awkward parts — big-endian counter packing, dynamic
   * truncation, and the step beyond 2^32.
   */
  const SEED_SHA1 = base32Encode(Buffer.from("12345678901234567890", "utf8"));

  const vectors: [number, string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    // Beyond 2^32 seconds. Catches a counter packed with 32-bit bitwise ops.
    [20000000000, "65353130"],
  ];

  for (const [time, expected] of vectors) {
    it(`produces ${expected} at t=${time}`, () => {
      expect(totpCode(SEED_SHA1, { now: time, digits: 8, algorithm: "sha1" })).toBe(expected);
    });
  }

  it("verifies its own generated codes", () => {
    for (const [time, code] of vectors) {
      const result = verifyTotp(SEED_SHA1, code, {
        now: time,
        digits: 8,
        algorithm: "sha1",
        window: 0,
      });
      expect(result.valid, `t=${time}`).toBe(true);
    }
  });
});

describe("verification behaviour", () => {
  const secret = generateTotpSecret();
  const now = 1_700_000_000;

  it("accepts the current code", () => {
    const code = totpCode(secret, { now });
    expect(verifyTotp(secret, code, { now })).toEqual({ valid: true, step: Math.floor(now / 30) });
  });

  it("accepts a code from the adjacent steps, for clock drift", () => {
    // A phone a few seconds out, or a user who starts typing just before a
    // rollover, must not be locked out.
    expect(verifyTotp(secret, totpCode(secret, { now: now - 30 }), { now }).valid).toBe(true);
    expect(verifyTotp(secret, totpCode(secret, { now: now + 30 }), { now }).valid).toBe(true);
  });

  it("rejects a code from outside the window", () => {
    expect(verifyTotp(secret, totpCode(secret, { now: now - 120 }), { now })).toEqual({
      valid: false,
      reason: "no_match",
    });
  });

  it("honours a zero window when strictness is wanted", () => {
    expect(verifyTotp(secret, totpCode(secret, { now: now - 30 }), { now, window: 0 }).valid).toBe(
      false,
    );
  });

  it("reports malformed input distinctly from a wrong code", () => {
    // Different causes deserve different handling: one is a typo, the other may
    // be an attack. Conflating them loses that signal.
    expect(verifyTotp(secret, "12345", { now }).valid).toBe(false);
    expect(verifyTotp(secret, "12345", { now })).toEqual({ valid: false, reason: "malformed" });
    expect(verifyTotp(secret, "abcdef", { now })).toEqual({ valid: false, reason: "malformed" });
    expect(verifyTotp(secret, "", { now })).toEqual({ valid: false, reason: "malformed" });
    expect(verifyTotp(secret, "1234567", { now })).toEqual({ valid: false, reason: "malformed" });
  });

  it("tolerates the spaces apps put in displayed codes", () => {
    const code = totpCode(secret, { now });
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    expect(verifyTotp(secret, spaced, { now }).valid).toBe(true);
  });

  it("returns the matched step, so the caller can prevent replay", () => {
    const result = verifyTotp(secret, totpCode(secret, { now: now - 30 }), { now });
    expect(result).toEqual({ valid: true, step: Math.floor(now / 30) - 1 });
  });
});

describe("replay prevention", () => {
  const secret = generateTotpSecret();
  const now = 1_700_000_000;
  const currentStep = Math.floor(now / 30);

  it("refuses a code whose step has already been used", () => {
    // Without this, a correct code is reusable for the rest of its window — which
    // is the whole exposure of shoulder-surfing or a phishing relay.
    const code = totpCode(secret, { now });
    expect(verifyTotp(secret, code, { now, lastAcceptedStep: currentStep })).toEqual({
      valid: false,
      reason: "replayed",
    });
  });

  it("refuses a code from an earlier step than the last accepted one", () => {
    const older = totpCode(secret, { now: now - 30 });
    expect(verifyTotp(secret, older, { now, lastAcceptedStep: currentStep })).toEqual({
      valid: false,
      reason: "replayed",
    });
  });

  it("accepts the next step after one has been consumed", () => {
    const next = now + 30;
    const code = totpCode(secret, { now: next });
    expect(verifyTotp(secret, code, { now: next, lastAcceptedStep: currentStep })).toEqual({
      valid: true,
      step: currentStep + 1,
    });
  });

  it("distinguishes a replay from a wrong code", () => {
    // A replay is a security event worth recording; a wrong code is usually a
    // typo. They must not arrive at the application as the same outcome.
    const code = totpCode(secret, { now });
    expect(verifyTotp(secret, code, { now, lastAcceptedStep: currentStep }).valid).toBe(false);
    const replay = verifyTotp(secret, code, { now, lastAcceptedStep: currentStep });
    const wrong = verifyTotp(secret, "000000", { now, lastAcceptedStep: null });
    expect(replay).toEqual({ valid: false, reason: "replayed" });
    // "000000" is a valid shape, so this is a genuine no-match rather than malformed.
    expect(wrong.valid).toBe(false);
    if (!wrong.valid) expect(wrong.reason).toBe("no_match");
  });

  it("treats a null last-step as never having authenticated", () => {
    const code = totpCode(secret, { now });
    expect(verifyTotp(secret, code, { now, lastAcceptedStep: null }).valid).toBe(true);
  });
});

describe("secret generation", () => {
  it("produces a 160-bit secret, per RFC 4226", () => {
    expect(base32Decode(generateTotpSecret())).toHaveLength(20);
  });

  it("never repeats", () => {
    expect(new Set(Array.from({ length: 2000 }, generateTotpSecret)).size).toBe(2000);
  });

  it("is decodable by an authenticator app's alphabet", () => {
    expect(generateTotpSecret()).toMatch(/^[A-Z2-7]+$/);
  });
});

describe("otpauth URI", () => {
  it("carries the parameters an authenticator app needs", () => {
    const secret = generateTotpSecret();
    const uri = otpauthUri({
      secretBase32: secret,
      issuer: "PulsePay Collect",
      account: "ada@example.com",
    });
    const parsed = new URL(uri);
    expect(parsed.protocol).toBe("otpauth:");
    expect(parsed.searchParams.get("secret")).toBe(secret);
    expect(parsed.searchParams.get("issuer")).toBe("PulsePay Collect");
    expect(parsed.searchParams.get("algorithm")).toBe("SHA1");
    expect(parsed.searchParams.get("digits")).toBe("6");
    expect(parsed.searchParams.get("period")).toBe("30");
  });

  it("labels the entry with both issuer and account", () => {
    // A user with more than one PulsePay account has to be able to tell the
    // entries apart in their app.
    const uri = otpauthUri({
      secretBase32: generateTotpSecret(),
      issuer: "PulsePay Collect",
      account: "ada@example.com",
    });
    expect(uri).toContain("PulsePay%20Collect:ada%40example.com");
  });
});
