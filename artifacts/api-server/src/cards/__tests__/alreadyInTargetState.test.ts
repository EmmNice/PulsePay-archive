import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describesAlreadyInTargetState } from "../../payment/adapters/swerv/status.js";

describe("recognising the provider saying 'it already is'", () => {
  it("reads Swerv's exact wording as settled", () => {
    expect(describesAlreadyInTargetState("unfreeze", "card is already unfrozen")).toBe(true);
    expect(describesAlreadyInTargetState("freeze", "card is already frozen")).toBe(true);
  });

  it("survives the adapter's own prefixing", () => {
    expect(
      describesAlreadyInTargetState("unfreeze", "unfreezeVirtualCard: card is already unfrozen"),
    ).toBe(true);
  });

  it("accepts the vocabulary the status endpoint uses for the same states", () => {
    expect(describesAlreadyInTargetState("freeze", "Card has already been blocked")).toBe(true);
    expect(describesAlreadyInTargetState("unfreeze", "card is already active")).toBe(true);
    expect(describesAlreadyInTargetState("terminate", "card already terminated")).toBe(true);
  });

  it("requires the phrase to AGREE with the operation", () => {
    expect(describesAlreadyInTargetState("freeze", "card is already unfrozen")).toBe(false);
    expect(describesAlreadyInTargetState("unfreeze", "card is already frozen")).toBe(false);
    expect(describesAlreadyInTargetState("terminate", "card is already active")).toBe(false);
  });

  it("does not treat every mention of 'already' as success", () => {
    expect(describesAlreadyInTargetState("freeze", "this request has already been received")).toBe(
      false,
    );
    expect(describesAlreadyInTargetState("unfreeze", "the card has already expired")).toBe(false);
  });

  it("is unmoved by real failures", () => {
    for (const message of [
      "card not found",
      "insufficient permissions",
      "504 Gateway Timeout",
      "",
      null,
      undefined,
    ]) {
      expect(describesAlreadyInTargetState("unfreeze", message)).toBe(false);
      expect(describesAlreadyInTargetState("freeze", message)).toBe(false);
    }
  });
});

describe("the adapter acts on it", () => {
  const adapter = readFileSync(
    join(__dirname, "..", "..", "payment", "adapters", "SwervAdapter.ts"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");

  it("settles the card instead of throwing", () => {
    expect(adapter).toContain("describesAlreadyInTargetState(operation, message)");
    expect(adapter).toMatch(
      /return \{ cardId, status: intendedStatusAfter\(operation\), confirmed: true \};/,
    );
  });

  it("still throws for everything else", () => {
    expect(adapter).toContain('throw this.fail(err, `${operation}VirtualCard`)');
  });
});

describe("a stuck card heals when its owner looks at it", () => {
  const routes = readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

  it("GET /api/cards reconciles a pending card inline", () => {
    const at = routes.indexOf('app.get("/api/cards"');
    expect(at).toBeGreaterThan(-1);
    const body = routes.slice(at, at + 2600);
    expect(body).toContain('c.status === "freeze_pending"');
    expect(body).toContain('c.status === "unfreeze_pending"');
    expect(body).toContain("cardLifecycle.retryPendingCard(");
    expect(body).toContain("cards = await storage.getVirtualCards(userId)");
  });

  it("is bounded, and cannot break the list read", () => {
    const at = routes.indexOf('app.get("/api/cards"');
    const body = routes.slice(at, at + 2600);
    expect(body).toContain("MAX_INLINE_CARD_RECONCILES");
    expect(body).toMatch(/catch[\s\S]{0,200}inline reconcile of/);
  });
});
