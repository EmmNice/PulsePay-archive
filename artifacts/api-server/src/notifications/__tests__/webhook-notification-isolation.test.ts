import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const HANDLER_PATH = join(__dirname, "..", "..", "webhooks", "swervWebhook.ts");
const HANDLER = readFileSync(HANDLER_PATH, "utf8");
const ROUTES = readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8");

const LINES = HANDLER.split("\n");
const ROUTE_LINES = ROUTES.split("\n");

function indexOfLine(lines: string[], predicate: (line: string) => boolean, from = 0): number {
  for (let i = from; i < lines.length; i += 1) {
    if (predicate(lines[i])) return i;
  }
  return -1;
}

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

const CARD_SPEND_NOTIFY = indexOfLine(LINES, (l) =>
  l.includes("dedupeKey: `card-spend:${eventKey}`"),
);

describe("the card-spend notification is isolated from the money path", () => {
  it("is present at all", () => {
    expect(CARD_SPEND_NOTIFY).toBeGreaterThan(-1);
  });

  it("is not awaited", () => {
    const callStart = lastIndexOfLine(
      LINES,
      (l) => l.includes("void notifyUser({"),
      CARD_SPEND_NOTIFY,
    );
    expect(callStart).toBeGreaterThan(-1);
    expect(callStart).toBeLessThan(CARD_SPEND_NOTIFY);

    const block = LINES.slice(callStart, CARD_SPEND_NOTIFY + 2).join("\n");
    expect(block).not.toMatch(/await\s+notifyUser/);
  });

  it("fires only for a settled debit", () => {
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
    const keyLine = indexOfLine(LINES, (l) => l.includes("const eventKey = providerTxnId"));
    expect(keyLine).toBeGreaterThan(-1);
    expect(keyLine).toBeLessThan(CARD_SPEND_NOTIFY);

    const block = LINES.slice(keyLine, CARD_SPEND_NOTIFY + 2).join("\n");
    expect(block).toContain("providerEventKey: eventKey");
    expect(block).toContain("dedupeKey: `card-spend:${eventKey}`");
  });

  it("is not inside a database transaction", () => {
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

    const afterFundingTransaction = LINES.slice(
      fundingTransactionEnd + 1,
      CARD_SPEND_NOTIFY,
    ).join("\n");
    expect(afterFundingTransaction).not.toMatch(/db\.transaction\(/);
  });
});

describe("every notification trigger is fire-and-forget", () => {
  it("uses void at each money-adjacent call site", () => {
    const inRoutes = ROUTE_LINES.filter((l) => l.includes("void notifyUser({")).length;
    expect(inRoutes).toBe(4);

    const inCardWebhook = LINES.filter((l) => l.includes("void notifyUser({")).length;
    expect(inCardWebhook).toBe(2);
  });

  it("never awaits notifyUser on a money path", () => {
    for (const [label, text] of [
      ["swervWebhook.ts", HANDLER],
      ["cards/failures.ts", readFileSync(join(__dirname, "..", "..", "cards", "failures.ts"), "utf8")],
      [
        "webhooks/handleInboundWebhook.ts",
        readFileSync(join(__dirname, "..", "..", "webhooks", "handleInboundWebhook.ts"), "utf8"),
      ],
    ] as const) {
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        if (!/await\s+notifyUser\(/.test(line)) return;
        const block = lines.slice(i, i + 40).join("\n");
        expect(
          block,
          `${label}:${i + 1} awaits notifyUser with no .catch — a push-queue failure there ` +
            `surfaces as a failed money operation`,
        ).toMatch(/\}\)\s*\.catch\(/);
      });
    }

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
      expect(ROUTES).not.toContain(`${gone}(`);
    }
  });

  it("keeps the admin broadcast out of the request path", () => {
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
