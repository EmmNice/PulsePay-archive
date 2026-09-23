import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A card webhook must not be able to fail because of a notification.
 *
 * These are source assertions, in the style of portal-entry-point.test.ts, because what
 * is being protected is an ORDERING and an ABSENCE — the notification comes last, it is
 * not awaited, and nothing in the money path depends on it. Neither property can be
 * observed from a unit test of `notifyUser`, and the alternative is a live provider
 * webhook against a real database.
 *
 * The failure this guards against is specific and expensive: if a rejection escaped the
 * notification call, the handler would fail, the issuer retries a failure — so a failure
 * to write a *notification* would produce repeated webhook deliveries against a card
 * balance that had already been debited.
 *
 * ## Why this file moved
 *
 * It used to read `routes/routes.ts`, because the card-spend notification lived in the
 * inline webhook handler of the previous card issuer. That issuer was removed on
 * 2026-09-07 and its handler with it — and removing it revealed that the push had ONLY
 * ever existed there, on a code path that never received a single delivery. So a customer
 * whose card was charged got an email and nothing on their phone, and the gap was
 * invisible because the code for it existed.
 *
 * The push now lives beside the email in the surviving handler, and this suite follows it.
 */

const HANDLER_PATH = join(__dirname, "..", "..", "webhooks", "swervWebhook.ts");
const HANDLER = readFileSync(HANDLER_PATH, "utf8");
const ROUTES = readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8");

/**
 * Located by line, not by stripping comments from the whole file.
 *
 * routes.ts contains the line comment "Unmatched /api/* must fail as JSON", and the
 * `/*` inside `/api/*` opens a block comment as far as the usual strip regex is
 * concerned — swallowing everything to the next close and taking real code with it.
 */
const LINES = HANDLER.split("\n");
const ROUTE_LINES = ROUTES.split("\n");

function indexOfLine(lines: string[], predicate: (line: string) => boolean, from = 0): number {
  for (let i = from; i < lines.length; i += 1) {
    if (predicate(lines[i])) return i;
  }
  return -1;
}

/**
 * The last matching line strictly BEFORE `before`.
 *
 * Scanning backwards from the anchor rather than forwards from a guessed offset: it finds the
 * call the anchor actually belongs to however tall that call grows.
 */
function lastIndexOfLine(
  lines: string[],
  predicate: (line: string) => boolean,
  before: number,
): number {
  for (let i = Math.min(before, lines.length) - 1; i >= 0; i -= 1) {
    if (predicate(lines[i])) return i;
  }
  return -1;
}

/** The card-spend branch of the card webhook. */
const CARD_SPEND_NOTIFY = indexOfLine(LINES, (l) =>
  l.includes("dedupeKey: `card-spend:${eventKey}`"),
);

describe("the card-spend notification is isolated from the money path", () => {
  it("is present at all", () => {
    // The assertion that would have caught the gap this file's header describes: a card
    // charge must reach the customer's phone, not only their inbox.
    expect(CARD_SPEND_NOTIFY).toBeGreaterThan(-1);
  });

  it("is not awaited", () => {
    /*
     * `void` rather than `await`. Awaiting would put the notification's latency and its
     * failure modes inside the webhook's response path.
     */
    /*
     * The NEAREST `void notifyUser({` above the dedupe key, found by scanning backwards.
     *
     * This used to start a forward scan at `CARD_SPEND_NOTIFY - 14`, which assumed the call was
     * at most fourteen lines tall. Adding two fields and a comment to that notification pushed
     * it past the window, `indexOfLine` returned -1, and the test failed for a reason that had
     * nothing to do with what it checks. A magic distance between two lines of source is not a
     * property worth asserting — "the call this dedupe key belongs to" is.
     */
    const callStart = lastIndexOfLine(
      LINES,
      (l) => l.includes("void notifyUser({"),
      CARD_SPEND_NOTIFY,
    );
    expect(callStart).toBeGreaterThan(-1);
    expect(callStart).toBeLessThan(CARD_SPEND_NOTIFY);

    // And specifically not awaited anywhere in that block.
    const block = LINES.slice(callStart, CARD_SPEND_NOTIFY + 2).join("\n");
    expect(block).not.toMatch(/await\s+notifyUser/);
  });

  it("fires only for a settled debit", () => {
    /*
     * A DECLINED transaction has its own notice with its own fee, a REVERSED one is money
     * coming back, and a CREDIT is a funding announced elsewhere. Alerting on any of those as
     * "card charged" would be telling the customer they had been debited when they had not.
     */
    const branch = indexOfLine(
      LINES,
      (l) => l.includes('status === "SUCCESS" && type === "DEBIT" && amount > 0'),
    );
    expect(branch).toBeGreaterThan(-1);
    expect(branch).toBeLessThan(CARD_SPEND_NOTIFY);
  });

  it("comes after the balance update, so nothing is announced before it is true", () => {
    const balance = indexOfLine(LINES, (l) => l.includes("balance: sql`GREATEST(0,"));
    expect(balance).toBeGreaterThan(-1);
    expect(balance).toBeLessThan(CARD_SPEND_NOTIFY);
  });

  it("derives its dedupe key from the provider's own transaction id", () => {
    /*
     * Duplicate suppression twice over, independently: card_webhook_events stops the
     * handler re-running, and UNIQUE(push_outbox.dedupe_key) stops a second enqueue
     * even if it somehow did.
     *
     * And the SAME key as the email, so a redelivery cannot produce one channel's duplicate
     * without the other's — two alerts for one purchase reads as being charged twice.
     */
    const keyLine = indexOfLine(LINES, (l) => l.includes("const eventKey = providerTxnId"));
    expect(keyLine).toBeGreaterThan(-1);
    expect(keyLine).toBeLessThan(CARD_SPEND_NOTIFY);

    const block = LINES.slice(keyLine, CARD_SPEND_NOTIFY + 2).join("\n");
    expect(block).toContain("providerEventKey: eventKey");
    expect(block).toContain("dedupeKey: `card-spend:${eventKey}`");
  });

  it("is not inside a database transaction", () => {
    /*
     * Funding now intentionally applies its balance and exactly-once claim in one transaction.
     * Locate that callback's explicit end rather than rejecting every transaction mentioned
     * between the relative-balance helper and the later card-spend notification.
     */
    const fundingTransaction = indexOfLine(LINES, (l) =>
      l.includes("const fundingLog = await db.transaction("),
    );
    const fundingTransactionEnd = indexOfLine(
      LINES,
      (l) => l.trim() === "});",
      fundingTransaction + 1,
    );
    expect(fundingTransaction).toBeGreaterThan(-1);
    expect(fundingTransactionEnd).toBeGreaterThan(fundingTransaction);
    expect(fundingTransactionEnd).toBeLessThan(CARD_SPEND_NOTIFY);

    // No later transaction may be opened around the notification call itself.
    const afterFundingTransaction = LINES.slice(
      fundingTransactionEnd + 1,
      CARD_SPEND_NOTIFY,
    ).join("\n");
    expect(afterFundingTransaction).not.toMatch(/db\.transaction\(/);
  });
});

describe("every notification trigger is fire-and-forget", () => {
  it("uses void at each money-adjacent call site", () => {
    /*
     * Wallet funded and the card maintenance NSF escalation in routes.ts, plus the transfer
     * hold. The admin broadcast is awaited on purpose: it is an admin request that should
     * report what it queued.
     *
     * The NSF one is a single `void notifyUser` inside a `notifyNsf` helper that all four
     * escalation stages call, so it counts once here. Its placement per stage and its dedupe key
     * are covered in __tests__/cardMaintenanceNsfNotifications.test.ts.
     *
     * This is a census, so the number moves when a trigger is added — deliberately. Raising it
     * without checking the new call site is `void`-ed would defeat the point: an awaited
     * `notifyUser` next to a debit lets a push-queue failure surface as a failed money operation.
     *
     * It went from 4 to 2 in routes.ts when the retired issuer's inline webhook handler was
     * deleted; the card-spend and card-status triggers moved out of this file's routes census
     * and into the card webhook module, where the census below counts them.
     *
     * Back to 4, and this is the census doing its job rather than a number being nudged. Two card
     * funding triggers were added:
     *
     *   • `/api/wallet/fund-card/verify` — the route the MOBILE APP funds through, which sent an
     *     email and no push at all.
     *   • `/api/wallet/fund-card/charge-saved` — one-tap funding with a stored card, same gap.
     *
     * Both are `void`-ed, both sit AFTER `storage.creditWallet` has returned, and neither is inside
     * a `db.transaction`. All three routes share the dedupe key `wallet-funded:${reference}` with
     * the browser callback and with the webhook's `notifyCredit`, because `creditNoteTag` collapses
     * every card-funding path onto one credit marker — so one funding must produce one banner, not
     * three. That parity is asserted in `__tests__/card-funding-hardening.test.ts`.
     */
    const inRoutes = ROUTE_LINES.filter((l) => l.includes("void notifyUser({")).length;
    expect(inRoutes).toBe(4);

    /*
     * 1 → 2 when the contactless-activation delivery was added. `card.contactless.activation`
     * now delivers the wallet-provisioning code to the card owner, and `deliverCardActivationCode`
     * fires an in-app nudge (no code in it — the row is durable) alongside the SMS and email that
     * carry the code. It is `void`-ed, sits outside any `db.transaction`, and cannot fail the
     * webhook — the census confirming exactly that is why the number is allowed to move.
     */
    const inCardWebhook = LINES.filter((l) => l.includes("void notifyUser({")).length;
    expect(inCardWebhook).toBe(2);
  });

  it("never awaits notifyUser on a money path", () => {
    /*
     * The general form, swept rather than counted, so a new trigger in a file this census does
     * not name still cannot be awaited beside a debit.
     *
     * The property is that a push failure cannot propagate into a money path — NOT that the
     * word `await` is absent. Two shapes satisfy it:
     *
     *   void notifyUser({ … })
     *   await notifyUser({ … }).catch(err => …)
     *
     * The second is deliberate in `cards/failures.ts`: the freeze path awaits so it can log
     * "froze this card but could not tell the customer" with the freeze still in context, and
     * the attached `.catch` is what makes that safe. A blanket ban on `await` would have made
     * that site throw away its diagnostic for no gain.
     *
     * So an awaited call is checked for its guard rather than forbidden.
     */
    for (const [label, text] of [
      ["swervWebhook.ts", HANDLER],
      ["cards/failures.ts", readFileSync(join(__dirname, "..", "..", "cards", "failures.ts"), "utf8")],
      /*
       * The shared inbound money pipeline, added when `notifyCredit` gained push. It is the highest-
       * stakes site in this sweep: it runs on every bank credit and every card funding that settles
       * by webhook, and providers retry aggressively on a slow ack — so an awaited push there would
       * turn a notification outage into duplicate webhook deliveries against a live credit path.
       */
      [
        "webhooks/handleInboundWebhook.ts",
        readFileSync(join(__dirname, "..", "..", "webhooks", "handleInboundWebhook.ts"), "utf8"),
      ],
    ] as const) {
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (!/await\s+notifyUser\(/.test(line)) return;
        // The call spans several lines; the guard sits on its closing `})`.
        const block = lines.slice(i, i + 40).join("\n");
        expect(
          block,
          `${label}:${i + 1} awaits notifyUser with no .catch — a push-queue failure there ` +
            `surfaces as a failed money operation`,
        ).toMatch(/\}\)\s*\.catch\(/);
      });
    }

    /*
     * routes.ts is allowed exactly ONE awaited call: the admin broadcast, which is an admin
     * request that should report what it queued rather than answer before it knows.
     *
     * Asserted as a count with the site identified, rather than exempted by file. A second
     * awaited call appearing here is the thing to catch, and blanket-exempting routes.ts —
     * which contains the wallet-credit and card-maintenance triggers — would exempt the file
     * where it matters most.
     */
    const awaited = ROUTE_LINES.map((l, i) => [l, i] as const).filter(([l]) =>
      /await\s+notifyUser\(/.test(l),
    );
    expect(awaited.map(([, i]) => i + 1)).toHaveLength(1);
    const [, at] = awaited[0]!;
    const context = ROUTE_LINES.slice(at, at + 14).join("\n");
    expect(context, "the one awaited notifyUser must be the admin broadcast").toContain(
      "broadcastId",
    );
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
    const credit = indexOfLine(ROUTE_LINES, (l) =>
      l.includes("await storage.creditWallet(wallet.id"),
    );
    const notify = indexOfLine(ROUTE_LINES, (l) =>
      l.includes("dedupeKey: `wallet-funded:${ref}`"),
    );
    expect(credit).toBeGreaterThan(-1);
    expect(notify).toBeGreaterThan(-1);
    expect(credit).toBeLessThan(notify);
  });
});
