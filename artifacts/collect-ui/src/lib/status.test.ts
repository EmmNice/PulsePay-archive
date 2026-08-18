import { describe, expect, it } from "vitest";
import { isIndeterminate, labelForStatus, toneForStatus } from "./status.js";

describe("toneForStatus", () => {
  it("shows an arrived payment as success", () => {
    expect(toneForStatus("succeeded")).toBe("success");
    expect(toneForStatus("successful")).toBe("success");
  });

  it("NEVER shows an indeterminate state as a warning or a failure", () => {
    /*
     * THE LOAD-BEARING ASSERTION OF THIS MODULE.
     *
     * The backend refuses to present an unknown provider outcome as a failure — a 202 whose
     * message may not say "failed". Colouring these amber or red in the UI would undo that
     * at the very last step and tell a merchant something broke while the money is in flight.
     */
    for (const status of ["pending", "processing", "awaiting_settlement", "settling", "retrying"]) {
      expect(toneForStatus(status), status).toBe("pending");
      expect(isIndeterminate(status), status).toBe(true);
    }
  });

  it("distinguishes settled from successful rather than making it a brighter green", () => {
    // Different facts: verified vs paid out. Same colour would imply one supersedes the other.
    expect(toneForStatus("successful")).toBe("success");
    expect(toneForStatus("settled")).toBe("info");
    expect(toneForStatus("settled")).not.toBe(toneForStatus("successful"));
  });

  it("treats a reversal as a warning and a chargeback as a danger", () => {
    // A reversal is money going back, which is normal. A chargeback is a dispute against us.
    expect(toneForStatus("reversed")).toBe("warning");
    expect(toneForStatus("refunded")).toBe("warning");
    expect(toneForStatus("chargeback")).toBe("danger");
    expect(toneForStatus("disputed")).toBe("danger");
  });

  it("keeps an expiry or cancellation neutral, not a failure", () => {
    // Nobody's money moved and nothing went wrong; red would imply an incident.
    expect(toneForStatus("expired")).toBe("neutral");
    expect(toneForStatus("cancelled")).toBe("neutral");
  });

  it("marks only a genuine failure as danger", () => {
    expect(toneForStatus("failed")).toBe("danger");
    expect(toneForStatus("exhausted")).toBe("danger");
  });

  it("renders an unknown status plainly instead of throwing", () => {
    // A status the UI has never seen must not be able to break a transaction list.
    expect(toneForStatus("some_new_backend_state")).toBe("neutral");
  });

  it("is case-insensitive", () => {
    expect(toneForStatus("SUCCEEDED")).toBe("success");
  });
});

describe("labelForStatus", () => {
  it("turns a machine enum into a sentence, not a shout", () => {
    expect(labelForStatus("awaiting_settlement")).toBe("Awaiting settlement");
    expect(labelForStatus("succeeded")).toBe("Succeeded");
    expect(labelForStatus("partially_refunded")).toBe("Partially refunded");
  });

  it("handles hyphens and stray whitespace", () => {
    expect(labelForStatus("provider-contradiction")).toBe("Provider contradiction");
    expect(labelForStatus("  settled ")).toBe("Settled");
  });

  it("does not render an empty label", () => {
    expect(labelForStatus("")).toBe("Unknown");
  });
});
