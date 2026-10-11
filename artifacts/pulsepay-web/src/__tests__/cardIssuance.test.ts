import { describe, expect, it } from "vitest";
import {
  CARD_ISSUANCE_STATUSES,
  isCardIssuanceProjection,
  isReviewIssuanceStatus,
  isTerminalIssuanceStatus,
  issuanceCustomerMessage,
  issuancePollInterval,
  loadActiveCardIssuance,
  saveActiveCardIssuance,
  clearActiveCardIssuance,
  type CardIssuanceProjection,
} from "@/lib/cardIssuance";

type TestCard = { cardId: string; status: string };
const projection = (overrides: Partial<CardIssuanceProjection<TestCard>> = {}): CardIssuanceProjection<TestCard> => ({
  code: "CARD_ISSUANCE_QUEUED",
  issuanceId: "f2612f24-89d6-4d2f-8a29-c40e4837ed9b",
  status: "QUEUED",
  currency: "USD",
  issuanceFeeNgn: 4800,
  retryAfterMs: 5000,
  card: { cardId: "ISSUANCE-1", status: "pending" },
  ...overrides,
});

describe("durable card issuance contract", () => {
  it("pins the exact status union and queued envelope", () => {
    expect(CARD_ISSUANCE_STATUSES).toHaveLength(10);
    expect(CARD_ISSUANCE_STATUSES).toContain("AWAITING_ACTIVATION");
    expect(isCardIssuanceProjection<TestCard>(projection())).toBe(true);
    expect(isCardIssuanceProjection<TestCard>({ ...projection(), status: "FAILED" })).toBe(false);
    expect(isCardIssuanceProjection<TestCard>(projection().card)).toBe(false);
  });

  it("uses bounded server timing, settles financially, and polls review states slowly", () => {
    expect(issuancePollInterval(projection({ retryAfterMs: 0 }))).toBe(1000);
    expect(issuancePollInterval(projection({ retryAfterMs: 90_000 }))).toBe(60_000);
    for (const status of ["SUCCEEDED", "REFUNDED"] as const) {
      expect(isTerminalIssuanceStatus(status)).toBe(true);
      expect(issuancePollInterval(projection({ status }))).toBe(false);
    }
    for (const status of ["OUTCOME_UNKNOWN", "NEEDS_REVIEW"] as const) {
      expect(isReviewIssuanceStatus(status)).toBe(true);
      expect(isTerminalIssuanceStatus(status)).toBe(false);
      expect(issuancePollInterval(projection({ status, retryAfterMs: null }))).toBe(60_000);
    }
  });

  it("persists only opaque per-user resume state and clears it after settlement/logout", () => {
    localStorage.clear();
    const saved = { issuanceId: projection().issuanceId, currency: "USD" as const };
    saveActiveCardIssuance("user-a", saved);
    expect(loadActiveCardIssuance("user-a")).toEqual(saved);
    expect(loadActiveCardIssuance("user-b")).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain("4242");
    clearActiveCardIssuance("user-a");
    expect(loadActiveCardIssuance("user-a")).toBeNull();
  });

  it("uses honest terminal customer messages", () => {
    expect(issuanceCustomerMessage(projection({ status: "REFUNDED" }))).toMatch(/returned/i);
    expect(issuanceCustomerMessage(projection({ status: "OUTCOME_UNKNOWN" }))).toMatch(/not confirmed/i);
    expect(issuanceCustomerMessage(projection({ status: "NEEDS_REVIEW" }))).toMatch(/support review/i);
  });
});


describe("web VirtualCards integration", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const source = fs.readFileSync(path.resolve(process.cwd(), "src/pages/VirtualCards.tsx"), "utf8");

  it("passes one confirmation-scoped idempotency key through apiRequest", () => {
    expect(source).toContain("setCreateIdempotencyKey(newIdempotencyKey())");
    expect(source).toContain("{ idempotencyKey: requestKey }");
    expect(source).toContain("const requestKey = createIdempotencyKey ?? newIdempotencyKey()");
  });

  it("branches the queued envelope and only opens its nested terminal card", () => {
    expect(source).toContain("isCardIssuanceProjection<VirtualCard>(response)");
    expect(source).toContain('/api/cards/issuances/${encodeURIComponent(activeIssuance!.issuanceId)}');
    expect(source).toContain('setView({ screen: "detail", card: projection.card })');
  });

  it("refreshes the key on price change and suppresses duplicate create controls", () => {
    const priceChanged = source.slice(source.indexOf('e?.code === "CARD_PRICE_CHANGED"'));
    expect(priceChanged.slice(0, 250)).toContain("setCreateIdempotencyKey(null)");
    expect(source).toContain("disabled={issuanceInProgress}");
  });
});
