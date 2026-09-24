import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const ROUTES = strip(readFileSync(join(__dirname, "..", "routes", "routes.ts"), "utf8"));

const ESCALATION = (() => {
  const at = ROUTES.indexOf("const stage = cardFees.nsfStageFor(daysOverdue)");
  expect(at, "the NSF escalation could not be located").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("[CardMaint] Cron error"));
})();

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
      expect(BRANCHES[stage]).toMatch(/emailUser\(/);
    },
  );

  it("sends exactly one notification per stage", () => {
    for (const [stage, body] of Object.entries(BRANCHES)) {
      const calls = body.match(/notifyNsf\(/g) ?? [];
      expect(calls.length, `${stage} should notify exactly once`).toBe(1);
    }
  });

  it("no stage was left behind", () => {
    const total = ESCALATION.match(/notifyNsf\(/g) ?? [];
    expect(total.length).toBe(4);
  });
});

describe("each stage's message belongs to that stage", () => {
  it("the notice stage says the fee is due, and does not claim the card is already gone", () => {
    expect(NOTIFICATIONS.notice).toMatch(/"Card maintenance fee due"/);
    expect(NOTIFICATIONS.notice).not.toMatch(/terminated|suspended/);
  });

  it("the reminder stage says it is still unpaid and counts down", () => {
    expect(NOTIFICATIONS.reminder).toMatch(/still unpaid|still outstanding/);
    expect(NOTIFICATIONS.reminder).toMatch(/\$\{remaining\}/);
    expect(NOTIFICATIONS.reminder).not.toMatch(/suspended/);
  });

  it("the final_warning stage announces the suspension it is performing", () => {
    expect(NOTIFICATIONS.final_warning).toMatch(/suspended/);
    expect(NOTIFICATIONS.final_warning).toMatch(/\$\{remaining\}/);
    expect(BRANCHES.final_warning).toMatch(/action: "FREEZE"/);
  });

  it("the terminate stage announces termination", () => {
    expect(NOTIFICATIONS.terminate).toMatch(/terminated/);
    expect(BRANCHES.terminate).toMatch(/action: "TERMINATE"/);
  });

  it("the escalating stages use `alert`, the early ones `warning`", () => {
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
    expect(HELPER).toMatch(/dedupeKey: /);
  });

  it("includes the card, so two cards do not silence each other", () => {
    expect(HELPER).toMatch(/dedupeKey: `card_nsf:\$\{card\.cardId\}/);
  });

  it("includes the billing cycle, so the same stage next cycle is a new event", () => {
    expect(HELPER).toMatch(/\$\{cycleKey\}/);
    expect(ESCALATION).toMatch(/const cycleKey = dueAt\.toISOString\(\)\.slice\(0, 10\)/);
  });

  it("includes the stage, so a later stage is not suppressed by an earlier one", () => {
    expect(HELPER).toMatch(/\$\{stage\}/);
  });

  it("derives the stage from the loop variable rather than hardcoding it per branch", () => {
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
    expect(HELPER).toMatch(/channelId: "transactions"/);
  });

  it("taps through to the cards screen", () => {
    expect(HELPER).toMatch(/data: \{ url: "\/cards" \}/);
  });

  it("cannot break the escalation if the notification fails", () => {
    expect(HELPER).toMatch(/void notifyUser\(\{/);
  });
});

describe("the wording no longer blames the wallet alone", () => {
  it("the notice does not tell a customer with a funded card to top up their wallet", () => {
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
    for (const [stage, body] of Object.entries(BRANCHES)) {
      expect(body, `${stage} must identify the card`).toMatch(/\$\{cardLabel\}/);
    }
    expect(ESCALATION).toMatch(/const cardLabel = `···\$\{card\.maskedNumber\?\.slice\(-4\)/);
  });
});
