/**
 * The receipt must not print zeros as if they were a meter token.
 *
 * The reported case, verbatim from a production receipt email:
 *
 *     Token : 0000-0000-0000-0000-0000 | BONUS : 0000-0000-0000-0000-0000
 *
 * Two faults in one string. It was stored and printed verbatim inside a block already headed "Your
 * meter token", so the label was repeated and a pipe and an unexplained second number sat on a
 * receipt for a real payment. And the value is a placeholder: the one thing a customer does with it
 * is type it into a meter, where zeros fail with no explanation.
 */
import { describe, it, expect } from "vitest";
import {
  isPlaceholderToken,
  parseMeterToken,
  meterTokenToStore,
} from "../electricityToken";

const REPORTED = "Token : 0000-0000-0000-0000-0000 | BONUS : 0000-0000-0000-0000-0000";

describe("the reported receipt", () => {
  it("is recognised as a placeholder, not a token", () => {
    const parts = parseMeterToken(REPORTED);
    expect(parts.placeholder).toBe(true);
    expect(parts.token).toBeNull();
  });

  it("does not surface the zeroed bonus either", () => {
    /*
     * Showing "Bonus: 0000-0000" while suppressing the token would be the same lie in a smaller
     * font.
     */
    expect(parseMeterToken(REPORTED).bonus).toBeNull();
  });

  it("is not stored, so no surface has to recognise it individually", () => {
    // One decision, made where the value arrives, rather than in the email AND the app AND the trace.
    expect(meterTokenToStore(REPORTED)).toBeNull();
  });
});

describe("a real token is kept exactly as issued", () => {
  it("strips the provider's label but not the separators", () => {
    /*
     * A meter keypad takes the digits and nothing else, so the grouping the provider chose is left
     * alone — but the label belongs to the transport, not to the token.
     */
    expect(parseMeterToken("Token : 1234-5678-9012-3456-7890")).toEqual({
      token: "1234-5678-9012-3456-7890",
      bonus: null,
      placeholder: false,
    });
  });

  it("reads a bonus token when there genuinely is one", () => {
    const parts = parseMeterToken("Token: 1111-2222 | BONUS: 3333-4444");
    expect(parts.token).toBe("1111-2222");
    expect(parts.bonus).toBe("3333-4444");
    expect(parts.placeholder).toBe(false);
  });

  it("keeps both for storage, in the provider's own shape", () => {
    expect(meterTokenToStore("Token: 1111-2222 | BONUS: 3333-4444")).toBe("1111-2222 | 3333-4444");
  });

  it("handles a bare token with no label or pipe", () => {
    // The shape a different provider would send, or a future version of this one.
    expect(parseMeterToken("26362054405982757802").token).toBe("26362054405982757802");
  });

  it("copes with the label spelled differently", () => {
    for (const raw of ["TOKEN:1111", "token - 1111", "Bonus Token : 1111"]) {
      expect(parseMeterToken(raw).token, raw).toBe("1111");
    }
  });

  it("keeps a real token that merely contains zeros", () => {
    /*
     * The check is deliberately narrow — ONLY all-zero. A cleverer "looks too regular" heuristic
     * would eventually discard somebody's working token and leave them unable to load electricity
     * they had paid for.
     */
    expect(parseMeterToken("0000-1234-0000-5678").token).toBe("0000-1234-0000-5678");
    expect(meterTokenToStore("1000-0000-0000-0000")).toBe("1000-0000-0000-0000");
  });
});

describe("isPlaceholderToken", () => {
  it("judges on the digits, whatever the separators", () => {
    for (const raw of ["0000-0000-0000", "0000 0000 0000", "00000000000", "0", "0-0-0"]) {
      expect(isPlaceholderToken(raw), raw).toBe(true);
    }
  });

  it("treats a value with no digits as unusable", () => {
    // Equally impossible to type into a meter.
    for (const raw of ["", "   ", "N/A", "----", null, undefined]) {
      expect(isPlaceholderToken(raw as any), String(raw)).toBe(true);
    }
  });

  it("accepts anything with a non-zero digit", () => {
    expect(isPlaceholderToken("0001")).toBe(false);
    expect(isPlaceholderToken("1234-5678")).toBe(false);
  });
});

describe("absence and presence are told apart", () => {
  it("reports nothing at all as neither a token nor a placeholder", () => {
    /*
     * "The provider sent no token" and "the provider sent a fake one" are different facts. Only the
     * second is worth a word to the customer about chasing it.
     */
    expect(parseMeterToken(null)).toEqual({ token: null, bonus: null, placeholder: false });
    expect(parseMeterToken("  ")).toEqual({ token: null, bonus: null, placeholder: false });
  });
});
