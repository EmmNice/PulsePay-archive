import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The Allawee webhook must not be able to fail because of a notification.
 *
 * These are source assertions, in the style of portal-entry-point.test.ts, because what
 * is being protected is an ORDERING and an ABSENCE — the notification comes last, it is
 * not awaited, and nothing in the money path depends on it. Neither property can be
 * observed from a unit test of `notifyUser`, and the alternative is a live provider
 * webhook against a real database.
 *
 * The failure this guards against is specific and expensive: if a rejection escaped the
 * notification call, this webhook would answer 500, and Allawee retries a 500 — so a
 * failure to write a *notification* would produce repeated webhook deliveries against a
 * card balance that had already been debited.
 */

const ROUTES = readFileSync(
  join(__dirname, "..", "..", "routes", "routes.ts"),
  "utf8",
);

/**
 * Located by line, not by stripping comments from the whole file.
 *
 * routes.ts contains the line comment "Unmatched /api/* must fail as JSON", and the
 * `/*` inside `/api/*` opens a block comment as far as the usual strip regex is
 * concerned — swallowing everything to the next close and taking real code with it.
 */
const LINES = ROUTES.split("\n");

function lineIndexOf(predicate: (line: string) => boolean, from = 0): number {
  for (let i = from; i < LINES.length; i += 1) {
    if (predicate(LINES[i])) return i;
  }
  return -1;
}

/** The card-spend branch of the Allawee webhook. */
const CARD_SPEND_NOTIFY = lineIndexOf((l) =>
  l.includes("dedupeKey: `card-spend:${eventKey}`"),
);

describe("the card-spend notification is isolated from the money path", () => {
  it("is present at all", () => {
    expect(CARD_SPEND_NOTIFY).toBeGreaterThan(-1);
  });

  it("is not awaited", () => {
    /*
     * `void` rather than `await`. Awaiting would put the notification's latency and its
     * failure modes inside the webhook's response path.
     */
    const callStart = lineIndexOf(
      (l) => l.includes("void notifyUser({"),
      Math.max(0, CARD_SPEND_NOTIFY - 12),
    );
    expect(callStart).toBeGreaterThan(-1);
    expect(callStart).toBeLessThan(CARD_SPEND_NOTIFY);

    // And specifically not awaited anywhere in that block.
    const block = LINES.slice(callStart, CARD_SPEND_NOTIFY + 2).join("\n");
    expect(block).not.toMatch(/await\s+notifyUser/);
  });

  it("comes after the idempotency gate, so a replay never reaches it", () => {
    // card_webhook_events is the unique-key insert that makes a replayed event return
    // early. The notification must sit below it.
    const gate = lineIndexOf((l) => l.includes("INSERT INTO card_webhook_events"));
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(CARD_SPEND_NOTIFY);
  });

  it("comes after the balance update and the transaction insert", () => {
    // Both money operations complete before anything is said to the customer.
    const balance = lineIndexOf((l) =>
      l.includes("await storage.updateVirtualCard(cardIdFromEvent"),
    );
    const ledger = lineIndexOf((l) => l.includes("await db.insert(cardTransactions)"));

    expect(balance).toBeGreaterThan(-1);
    expect(ledger).toBeGreaterThan(-1);
    expect(balance).toBeLessThan(CARD_SPEND_NOTIFY);
    expect(ledger).toBeLessThan(CARD_SPEND_NOTIFY);
  });

  it("derives its dedupe key from the webhook's own idempotency key", () => {
    /*
     * Duplicate suppression twice over, independently: card_webhook_events stops the
     * handler re-running, and UNIQUE(push_outbox.dedupe_key) stops a second enqueue
     * even if it somehow did.
     */
    expect(LINES[CARD_SPEND_NOTIFY]).toContain("eventKey");
  });

  it("is not inside a database transaction", () => {
    /*
     * A notification enqueue inside the money transaction would make a push failure
     * able to roll back a debit. Checked by confirming no `db.transaction` opens
     * between the idempotency gate and the notification.
     */
    const gate = lineIndexOf((l) => l.includes("INSERT INTO card_webhook_events"));
    const between = LINES.slice(gate, CARD_SPEND_NOTIFY).join("\n");
    expect(between).not.toMatch(/db\.transaction\(/);
  });
});

describe("every notification trigger is fire-and-forget", () => {
  it("uses void at each money-adjacent call site", () => {
    /*
     * Card status, card spend, wallet funded, and the card maintenance NSF escalation. The admin
     * broadcast is awaited on purpose: it is an admin request that should report what it queued.
     *
     * The NSF one is a single `void notifyUser` inside a `notifyNsf` helper that all four
     * escalation stages call, so it counts once here. Its placement per stage and its dedupe key
     * are covered in __tests__/cardMaintenanceNsfNotifications.test.ts.
     *
     * This is a census, so the number moves when a trigger is added — deliberately. Raising it
     * without checking the new call site is `void`-ed would defeat the point: an awaited
     * `notifyUser` next to a debit lets a push-queue failure surface as a failed money operation.
     */
    const voided = LINES.filter((l) => l.includes("void notifyUser({")).length;
    expect(voided).toBe(4);
  });

  it("no longer fans out Web Push inline", () => {
    for (const gone of [
      "sendWebPush",
      "getPushSubscriptions",
      "getAllPushSubscriptions",
      "savePushSubscription",
      'from "web-push"',
    ]) {
      // Comments explaining the removal are fine; calls are not.
      expect(ROUTES).not.toContain(`${gone}(`);
    }
  });

  it("keeps the admin broadcast out of the request path", () => {
    /*
     * The old version issued one createNotification per user and then one
     * webpush.sendNotification per subscription, unbounded, inside an admin HTTP
     * request. It is now queued for the worker.
     */
    expect(ROUTES).toContain("notifyAllUsers(");
    expect(ROUTES).not.toMatch(/allSubs\.map/);
  });
});

describe("the wallet-funded trigger", () => {
  it("fires after the credit has committed, and is deduped on the gateway reference", () => {
    const credit = lineIndexOf((l) => l.includes("await storage.creditWallet(wallet.id"));
    const notify = lineIndexOf(
      (l) => l.includes("dedupeKey: `wallet-funded:${ref}`"),
    );
    expect(credit).toBeGreaterThan(-1);
    expect(notify).toBeGreaterThan(-1);
    expect(credit).toBeLessThan(notify);
  });
});
