/**
 * The NSF escalation must tell the customer, not just email into the void.
 *
 * ## What happened
 *
 * All four stages of the non-payment pipeline called `emailUser`, whose own comment states it
 * "sends email and nothing else — no in-app row, no push". The account in the reported incident
 * had **zero in-app notifications across all four cards**. The grace period — notice, reminder,
 * freeze, terminate — ran exactly as designed and completely silently. The first thing the
 * customer knew about it was a card that had stopped working.
 *
 * ## Why this file is mostly about PLACEMENT
 *
 * A previous attempt at this was written and then reverted, for two reasons worth pinning:
 *
 * 1. The calls landed in the **wrong branches** — all three warnings ended up inside the "fee
 *    due" stage, so a customer at day 7 got the day-0 message and the freeze was never announced.
 * 2. `NotifyUserInput` requires a **`dedupeKey`**, which exists precisely so that a cron finding
 *    the same stage current on consecutive days does not send the same push every morning.
 *
 * So the assertions below are about which branch each call sits in, and about the shape of the key.
 * The wording is checked only where getting it wrong would mislead the customer about what to do.
 *
 * As in the sibling files, these are source assertions: the cron is a closure inside
 * `registerRoutes` and cannot be invoked without booting the server. They prove the calls are in
 * the right places with the right keys; they do not prove a push was delivered.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const ROUTES = strip(readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8"));

/** The four-stage escalation, from the stage derivation to the end of the loop body. */
const ESCALATION = (() => {
  const at = ROUTES.indexOf("const stage = cardFees.nsfStageFor(daysOverdue)");
  expect(at, "the NSF escalation could not be located").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("[CardMaint] Cron error"));
})();

/**
 * One stage's branch, sliced from its own `if`/`else if` to the next.
 *
 * Slicing per branch is the entire point: a call sitting in the wrong branch is the exact defect
 * that caused the previous attempt to be reverted, and a whole-file `toMatch` cannot see it.
 */
const stageBranch = (stage: "notice" | "reminder" | "final_warning" | "terminate") => {
  const marker = `stage === "${stage}"`;
  const at = ESCALATION.indexOf(marker);
  expect(at, `the ${stage} branch could not be located`).toBeGreaterThan(-1);
  const order = ["notice", "reminder", "final_warning", "terminate"] as const;
  const next = order[order.indexOf(stage) + 1];
  const end = next ? ESCALATION.indexOf(`stage === "${next}"`) : ESCALATION.length;
  expect(end).toBeGreaterThan(at);
  return ESCALATION.slice(at, end);
};

const BRANCHES = {
  notice: stageBranch("notice"),
  reminder: stageBranch("reminder"),
  final_warning: stageBranch("final_warning"),
  terminate: stageBranch("terminate"),
} as const;

/**
 * Just the `notifyNsf(...)` call from a branch — its title, body and type.
 *
 * Separated from the branch because a branch legitimately contains words the notification must
 * not: the day-0 notice warns that the card "will be permanently terminated" in N days, so
 * asserting `not.toMatch(/terminated/)` over the whole branch fails on correct code. The property
 * that actually matters is what the customer is *told right now*, which is this call and nothing
 * else. An earlier version of this file got that wrong and the assertion caught it.
 */
const notifyCall = (stage: keyof typeof BRANCHES) => {
  const body = BRANCHES[stage];
  const at = body.indexOf("notifyNsf(");
  expect(at, `${stage} has no notifyNsf call`).toBeGreaterThan(-1);
  const end = body.indexOf("\n              );", at);
  expect(end, `${stage}'s notifyNsf call is not closed as expected`).toBeGreaterThan(at);
  return body.slice(at, end);
};

const NOTIFICATIONS = {
  notice: notifyCall("notice"),
  reminder: notifyCall("reminder"),
  final_warning: notifyCall("final_warning"),
  terminate: notifyCall("terminate"),
} as const;

describe("the customer is told on every stage, not just emailed", () => {
  it.each(["notice", "reminder", "final_warning", "terminate"] as const)(
    "the %s stage sends an in-app notification and a push",
    (stage) => {
      expect(BRANCHES[stage]).toMatch(/notifyNsf\(/);
    },
  );

  it.each(["notice", "reminder", "final_warning", "terminate"] as const)(
    "the %s stage still sends its email — three channels, not a replacement",
    (stage) => {
      /*
       * Email is the channel that reaches a customer who has denied push permission or has not
       * opened the app in a month. Swapping it out for push would be a downgrade for exactly the
       * customers most likely to be missing a fee.
       */
      expect(BRANCHES[stage]).toMatch(/emailUser\(/);
    },
  );

  it("sends exactly one notification per stage", () => {
    /*
     * Two calls in one branch means two pushes for one event. The dedupe key would suppress the
     * second only if it were identical, which is not something to rely on for correctness.
     */
    for (const [stage, body] of Object.entries(BRANCHES)) {
      const calls = body.match(/notifyNsf\(/g) ?? [];
      expect(calls.length, `${stage} should notify exactly once`).toBe(1);
    }
  });

  it("no stage was left behind", () => {
    // Four stages exist in NSF_SCHEDULE; four branches must notify.
    const total = ESCALATION.match(/notifyNsf\(/g) ?? [];
    expect(total.length).toBe(4);
  });
});

describe("each stage's message belongs to that stage", () => {
  /*
   * The regression that got the previous attempt reverted: every warning clustered into the "fee
   * due" branch. Each assertion below names a phrase that is only correct for its own stage, so a
   * call moved into the wrong branch fails here.
   */
  it("the notice stage says the fee is due, and does not claim the card is already gone", () => {
    expect(NOTIFICATIONS.notice).toMatch(/"Card maintenance fee due"/);
    /*
     * Present tense matters here. At day 0 the card still works, so a notification saying it was
     * suspended or terminated would be false — and it is precisely what landed in this branch
     * when the previous attempt clustered the stages together.
     */
    expect(NOTIFICATIONS.notice).not.toMatch(/terminated|suspended/);
  });

  it("the reminder stage says it is still unpaid and counts down", () => {
    expect(NOTIFICATIONS.reminder).toMatch(/still unpaid|still outstanding/);
    expect(NOTIFICATIONS.reminder).toMatch(/\$\{remaining\}/);
    expect(NOTIFICATIONS.reminder).not.toMatch(/suspended/);
  });

  it("the final_warning stage announces the suspension it is performing", () => {
    /*
     * This branch actually freezes the card. Announcing anything softer would leave the customer
     * with a dead card and a message telling them it was merely overdue.
     */
    expect(NOTIFICATIONS.final_warning).toMatch(/suspended/);
    expect(NOTIFICATIONS.final_warning).toMatch(/\$\{remaining\}/);
    expect(BRANCHES.final_warning).toMatch(/action: "FREEZE"/);
  });

  it("the terminate stage announces termination", () => {
    expect(NOTIFICATIONS.terminate).toMatch(/terminated/);
    expect(BRANCHES.terminate).toMatch(/action: "TERMINATE"/);
  });

  it("the escalating stages use `alert`, the early ones `warning`", () => {
    /*
     * The type drives the in-app row's presentation. A card being frozen or destroyed is not the
     * same severity as a fee being due, and flattening them removes the only signal the customer
     * has that the situation has got worse.
     */
    expect(NOTIFICATIONS.notice).toMatch(/"warning",/);
    expect(NOTIFICATIONS.reminder).toMatch(/"warning",/);
    expect(NOTIFICATIONS.final_warning).toMatch(/"alert",/);
    expect(NOTIFICATIONS.terminate).toMatch(/"alert",/);
  });
});

describe("the dedupe key stops the cron spamming without silencing next cycle", () => {
  const HELPER = ESCALATION.slice(
    ESCALATION.indexOf("const notifyNsf ="),
    ESCALATION.indexOf('if (stage === "notice")'),
  );

  it("a key is supplied at all", () => {
    // `NotifyUserInput.dedupeKey` is required; omitting it is a typecheck failure, but the shape
    // of the key is what makes it useful and that is not typechecked at all.
    expect(HELPER).toMatch(/dedupeKey: /);
  });

  it("includes the card, so two cards do not silence each other", () => {
    /*
     * Without the card id, a customer holding two overdue cards would be told about one of them
     * and never about the other — the unique index would suppress the second as a duplicate.
     */
    expect(HELPER).toMatch(/dedupeKey: `card_nsf:\$\{card\.cardId\}/);
  });

  it("includes the billing cycle, so the same stage next cycle is a new event", () => {
    /*
     * The failure mode of a key without the cycle: this month's day-3 reminder suppresses every
     * future month's day-3 reminder, permanently. The card would go quiet after one cycle.
     */
    expect(HELPER).toMatch(/\$\{cycleKey\}/);
    expect(ESCALATION).toMatch(/const cycleKey = dueAt\.toISOString\(\)\.slice\(0, 10\)/);
  });

  it("includes the stage, so a later stage is not suppressed by an earlier one", () => {
    /*
     * And the opposite failure: a key of card+cycle only would mean the day-0 notice suppresses
     * the freeze warning and the termination notice for the whole cycle — the customer hears once
     * that a fee is due and never that the card was destroyed.
     */
    expect(HELPER).toMatch(/\$\{stage\}/);
  });

  it("derives the stage from the loop variable rather than hardcoding it per branch", () => {
    /*
     * `${stage}` in the shared helper cannot disagree with the branch it is called from. A
     * hardcoded string per call site can, and that is precisely the mistake that clustered all
     * three warnings into one stage last time.
     */
    for (const [name, body] of Object.entries(BRANCHES)) {
      expect(body, `${name} must not hardcode a stage into a dedupe key`).not.toMatch(
        /dedupeKey:/,
      );
    }
  });
});

describe("the push is routed and prioritised correctly", () => {
  const HELPER = ESCALATION.slice(
    ESCALATION.indexOf("const notifyNsf ="),
    ESCALATION.indexOf('if (stage === "notice")'),
  );

  it("uses the max-importance transactions channel", () => {
    // Android fixes a channel's importance when it is created and it cannot be raised later, so
    // sending this on `general` would be permanently quiet on every device already registered.
    expect(HELPER).toMatch(/channelId: "transactions"/);
  });

  it("taps through to the cards screen", () => {
    expect(HELPER).toMatch(/data: \{ url: "\/cards" \}/);
  });

  it("cannot break the escalation if the notification fails", () => {
    /*
     * `notifyUser` never throws by design, and the call is `void`-ed so nothing awaits it. If a
     * notification failure could propagate here it would abort the loop iteration — and a card
     * would skip its freeze because a push queue was full.
     */
    expect(HELPER).toMatch(/void notifyUser\(\{/);
  });
});

describe("the wording no longer blames the wallet alone", () => {
  it("the notice does not tell a customer with a funded card to top up their wallet", () => {
    /*
     * "your wallet balance is not enough to cover it" was true when the wallet was the only
     * source. Now that the fee is attempted against the card's own balance first, that sentence
     * misdirects exactly the customer who is about to lose a funded card — it names the one
     * account that is no longer decisive. This is the customer-facing half of the same defect.
     */
    expect(BRANCHES.notice).not.toMatch(/your wallet balance is not enough/);
    expect(BRANCHES.notice).toMatch(/neither the card's own balance nor your naira wallet/);
  });

  it("the actionable stages offer both remedies", () => {
    for (const stage of ["notice", "reminder", "final_warning"] as const) {
      expect(BRANCHES[stage], `${stage} should mention funding the card, not only the wallet`)
        .toMatch(/Add money to the card|add money/i);
    }
  });

  it("every stage names which card it is about", () => {
    /*
     * The incident account held four cards. "Your virtual card has been terminated" identifies
     * none of them, and a customer cannot act on it.
     */
    for (const [stage, body] of Object.entries(BRANCHES)) {
      expect(body, `${stage} must identify the card`).toMatch(/\$\{cardLabel\}/);
    }
    expect(ESCALATION).toMatch(/const cardLabel = `···\$\{card\.maskedNumber\?\.slice\(-4\)/);
  });
});
