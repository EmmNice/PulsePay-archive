/**
 * "Card is already unfrozen" is a success, and reading it as a failure froze a working card.
 * ─────────────────────────────────────────────────────────────────────────────
 * The reported bug: "I freeze my card and try to unfreeze its not working and even to freeze again
 * not still working". The card face read FROZEN BY YOU and both controls had disappeared.
 *
 * What the two systems actually held, read live:
 *
 *     PulsePay: status=unfreeze_pending  providerStatus=frozen  sync=FAILED  syncAttempts=4
 *               lastError="unfreezeVirtualCard: card is already unfrozen"
 *     Swerv:    GET /cards/card_19Lrk… → { "status": "ACTIVE" }
 *
 * The card was ACTIVE at the issuer the entire time. Swerv refuses `POST /cards/{id}/unfreeze` on a
 * card that is not frozen, with a 400 — and PulsePay classified that as the unfreeze having failed,
 * left the row in `unfreeze_pending`, and retried on a backoff that grows into hours. Because
 * `cardStateOf` reports `unfreeze_pending` as FROZEN_BY_CUSTOMER, a perfectly usable card was
 * displayed as frozen and made unusable by the very error that said it was not frozen.
 *
 * These operations ask for a STATE, not for an event. If the provider says the card is already in
 * it, the intent is satisfied and there is nothing to retry.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describesAlreadyInTargetState } from "../../payment/adapters/swerv/status.js";

describe("recognising the provider saying 'it already is'", () => {
  it("reads Swerv's exact wording as settled", () => {
    // The message from production, verbatim.
    expect(describesAlreadyInTargetState("unfreeze", "card is already unfrozen")).toBe(true);
    expect(describesAlreadyInTargetState("freeze", "card is already frozen")).toBe(true);
  });

  it("survives the adapter's own prefixing", () => {
    // What actually reaches the catch: `${operation}VirtualCard: ${provider message}`.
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
    /*
     * The important boundary. "Already unfrozen" in reply to a FREEZE is not success — it is the
     * provider contradicting what we asked for, and that must stay a failure so the reconciler
     * investigates rather than the card being settled into a state nobody requested.
     */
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
    /*
     * And reports it as CONFIRMED, unlike the accepted-but-unapplied case: the provider is not
     * promising to act here, it is stating that the card is already in this state. The two must not
     * collapse — one settles the card, the other has to leave it pending.
     */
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
    /*
     * Without this the only thing that resolves a stuck card is the five-minute cron, which honours
     * an exponential backoff — so after a few attempts the customer waits hours holding a card the
     * issuer may already have settled. Opening the screen is the retry, the same pattern the
     * card-eligibility check uses.
     */
    const at = routes.indexOf('app.get("/api/cards"');
    expect(at).toBeGreaterThan(-1);
    const body = routes.slice(at, at + 2600);
    expect(body).toContain('c.status === "freeze_pending"');
    expect(body).toContain('c.status === "unfreeze_pending"');
    expect(body).toContain("cardLifecycle.retryPendingCard(");
    // And re-reads, so the settled state is on THIS response rather than the next one.
    expect(body).toContain("cards = await storage.getVirtualCards(userId)");
  });

  it("is bounded, and cannot break the list read", () => {
    const at = routes.indexOf('app.get("/api/cards"');
    const body = routes.slice(at, at + 2600);
    expect(body).toContain("MAX_INLINE_CARD_RECONCILES");
    // A provider failure must leave the rows alone and still render the screen.
    expect(body).toMatch(/catch[\s\S]{0,200}inline reconcile of/);
  });
});
