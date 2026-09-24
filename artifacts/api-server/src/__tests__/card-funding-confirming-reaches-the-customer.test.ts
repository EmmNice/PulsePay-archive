import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const MOBILE = path.resolve(__dirname, "../../../pulsepay-mobile");
const WEB = path.resolve(__dirname, "../../../pulsepay-web/src");

const read = (p: string): string => fs.readFileSync(p, "utf8");

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const CARD_DETAIL = path.join(MOBILE, "app/card-detail.tsx");
const VIRTUAL_CARDS = path.join(WEB, "pages/VirtualCards.tsx");

describe("the files this sweep depends on", () => {
  it("exist, so a rename cannot turn these assertions into a no-op", () => {
    expect(fs.existsSync(CARD_DETAIL)).toBe(true);
    expect(fs.existsSync(VIRTUAL_CARDS)).toBe(true);
  });
});

describe("mobile tells the customer a funding is still being confirmed", () => {
  const code = codeOnly(read(CARD_DETAIL));

  it("reads the funding response instead of discarding it", () => {
    expect(code).toMatch(/const result = await api\.post<[^>]*>\(\s*`\/api\/cards\/\$\{cardId\}\/fund`/);
  });

  it("branches on FUNDING_CONFIRMING", () => {
    expect(code).toMatch(/result\?\.code === 'FUNDING_CONFIRMING'/);
  });

  it("shows a dialog on that branch rather than an unqualified success", () => {
    const branch = code.slice(code.indexOf("FUNDING_CONFIRMING"));
    expect(branch).toMatch(/setDialog\(\{/);
    expect(branch.slice(0, 600)).toMatch(/tone: 'info'/);
  });

  it("names the naira amount the customer was actually debited", () => {
    const branch = code.slice(code.indexOf("FUNDING_CONFIRMING"));
    expect(branch.slice(0, 900)).toMatch(/formatCardAmount\(fundNgn, 'NGN'\)/);
  });

  it("tells them not to repeat it, because a retry debits the wallet again", () => {
    const branch = code.slice(code.indexOf("FUNDING_CONFIRMING"));
    expect(branch.slice(0, 900)).toMatch(/do not repeat this/i);
  });

  it("promises no duration and no automatic completion", () => {
    const branch = code.slice(code.indexOf("FUNDING_CONFIRMING"), code.indexOf("FUNDING_CONFIRMING") + 900);
    expect(branch).not.toMatch(/within a few (minutes|hours)|shortly, usually/i);
    expect(branch).not.toMatch(/shortly/i);
    expect(branch).not.toMatch(/notification once it completes/i);
  });

  it("says the balance has not changed yet, and points at support", () => {
    const branch = code.slice(code.indexOf("FUNDING_CONFIRMING"), code.indexOf("FUNDING_CONFIRMING") + 900);
    expect(branch).toMatch(/balance is unchanged for now/i);
    expect(branch).toMatch(/contact support/i);
  });
});

describe("the server's 202 copy promises nothing it cannot keep", () => {
  const ROUTES = path.resolve(__dirname, "../routes/routes.ts");
  const code = codeOnly(read(ROUTES));
  const messages = [...code.matchAll(/code: "FUNDING_CONFIRMING",\s*message:\s*((?:\s*"[^"]*"\s*\+?)+)/g)]
    .map((m) => m[1]!.replace(/"\s*\+\s*"/g, "").replace(/"/g, "").trim());

  it("finds both of them, so a rename cannot make this vacuous", () => {
    expect(messages).toHaveLength(2);
  });

  it("names no duration", () => {
    for (const message of messages) {
      expect(message, message).not.toMatch(/shortly|within a few|minutes|hours/i);
    }
  });

  it("promises no automatic completion or notification", () => {
    for (const message of messages) {
      expect(message, message).not.toMatch(/will be updated|will update|notif/i);
    }
  });

  it("keeps the substance: confirming, unchanged, do not retry, contact support", () => {
    for (const message of messages) {
      expect(message, message).toMatch(/confirming this funding with the card issuer/i);
      expect(message, message).toMatch(/balance is unchanged for now/i);
      expect(message, message).toMatch(/do not try again/i);
      expect(message, message).toMatch(/contact support/i);
    }
  });
});

describe("web never renders the 202 envelope as a card", () => {
  const code = codeOnly(read(VIRTUAL_CARDS));

  it("branches on FUNDING_CONFIRMING before touching the view", () => {
    expect(code).toMatch(/updated\?\.code === "FUNDING_CONFIRMING"/);
  });

  it("keeps the customer on the card they were funding, from view state", () => {
    const branch = code.slice(code.indexOf('updated?.code === "FUNDING_CONFIRMING"'));
    expect(branch.slice(0, 700)).toMatch(
      /if \(view\.screen === "fund"\) setView\(\{ screen: "detail", card: view\.card \}\)/,
    );
  });

  it("returns from that branch, so the success path cannot also run", () => {
    const at = code.indexOf('updated?.code === "FUNDING_CONFIRMING"');
    expect(at).toBeGreaterThan(-1);
    const after = code.slice(at);
    const returns = after.indexOf("return;");
    const envelopeAsCard = after.indexOf('card: updated }');
    expect(returns).toBeGreaterThan(-1);
    expect(envelopeAsCard).toBeGreaterThan(-1);
    expect(returns).toBeLessThan(envelopeAsCard);
  });

  it("toasts unconditionally on that branch, not only when alerts are enabled", () => {
    const at = code.indexOf('updated?.code === "FUNDING_CONFIRMING"');
    const branch = code.slice(at, at + 700);
    expect(branch).toMatch(/toast\(\{/);
    expect(branch.slice(0, branch.indexOf("toast({"))).not.toMatch(/alertsEnabled/);
  });

  it("does not print a dollar figure or a 1:1 rate for a naira funding", () => {
    expect(code).toMatch(/updated\.currency === "USD" && updated\.conversion/);
  });
});

describe("web withdraws in the card's own currency", () => {
  const code = codeOnly(read(VIRTUAL_CARDS));

  it("sends amountNgn for a naira card and amountUsd for a dollar one", () => {
    expect(code).toMatch(
      /currency === "NGN" \? \{ amountNgn: amount \} : \{ amountUsd: amount \}/,
    );
  });

  it("no longer sends amountUsd unconditionally", () => {
    expect(code).not.toMatch(/\n\s+amountUsd: amount,/);
  });

  it("carries the currency through the PIN action, since that is what authorises it", () => {
    expect(code).toMatch(/kind: "withdraw";[^}]*currency: "USD" \| "NGN"/);
    expect(code).toMatch(/currency: pinAction\.currency/);
    expect(code).toMatch(/currency: isUsd \? "USD" : "NGN"/);
  });

  it("shows the PIN confirmation figure in the card's currency", () => {
    const at = code.indexOf('kind: "withdraw",');
    expect(at).toBeGreaterThan(-1);
    const action = code.slice(at, at + 900);
    expect(action).toMatch(/summary: `Move \$\{/);
    expect(action).toMatch(/isUsd\s*\?\s*`\$\$\{parseFloat\(withdrawAmt\)\.toFixed\(2\)\}`/);
    expect(action).toMatch(/₦\$\{parseFloat\(withdrawAmt\)\.toLocaleString\("en-NG"/);
  });

  it("does not hardcode a dollar sign in that summary", () => {
    const at = code.indexOf('kind: "withdraw",');
    const action = code.slice(at, at + 900);
    expect(action).not.toMatch(/summary: `Move \$\$\{parseFloat\(withdrawAmt\)\.toFixed\(2\)\} from/);
  });
});
