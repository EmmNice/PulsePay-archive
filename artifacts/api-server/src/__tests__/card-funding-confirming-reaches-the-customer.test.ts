import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * The 202 has to reach the customer, and the amount has to be in the card's currency.
 *
 * ## Why this file exists
 *
 * `POST /api/cards/:cardId/fund` answers `202 { code: "FUNDING_CONFIRMING" }` when the issuer
 * does not state an outcome. On that path the wallet debit is KEPT and the card is deliberately
 * NOT credited, because refunding a funding the issuer did apply would buy the customer's money
 * twice. That is the right server behaviour, and it is only safe if the customer is TOLD.
 *
 * Neither app told them. Both HTTP clients resolve on any `ok` response and 202 is `ok`, so:
 *
 *   · mobile fired a success haptic, closed the sheet, and showed an unchanged balance;
 *   · web passed the `{ code, message }` envelope to `setView({ card: updated })`, and the
 *     detail screen rendered `parseFloat(undefined)` as the balance — the customer's card
 *     read **"₦NaN"**, on a card that may be USD, with no toast at all.
 *
 * ## Why it is not an edge case
 *
 * Verified against the issuer's sandbox on 2026-09-09, through PulsePay's own adapter: EVERY
 * funding answers `PROCESSING`, for both currencies. `fundCardAtIssuer(250, "NGN")` returned
 * PROCESSING and the balance still moved 401 → 651; the same for $1 on a USD card. So the
 * indeterminate branch is the ORDINARY path, and the silent-success bug fired on essentially
 * every top-up rather than on rare failures.
 *
 * These are source assertions rather than rendering tests because that is the level the defect
 * lived at — a missing branch, in a file with no test harness of its own. A source sweep that
 * cannot find its file fails loudly rather than passing vacuously.
 */
const MOBILE = path.resolve(__dirname, "../../../pulsepay-mobile");
const WEB = path.resolve(__dirname, "../../../pulsepay-web/src");

const read = (p: string): string => fs.readFileSync(p, "utf8");

/** Comments describe the rule; only code can break it. */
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
    /*
     * The bug in one line: `await api.post(...)` with no assignment. Nothing could branch on
     * the answer, so a 202 and a 200 were the same event.
     */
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

  /*
   * No duration, AND no promise that it finishes by itself.
   *
   * The old copy said the balance "will update shortly" and "you will receive a notification once
   * it completes". Both were unconditional. The reconciler does notify on a settlement it can
   * reach — but it can only reach a funding the issuer IDENTIFIED. When the issuer confirms a
   * credit and returns no transaction id there is nothing to verify against, so the row is closed
   * by a person; a promised notification for that case is a promise the platform cannot keep.
   *
   * The assertion was widened from "no duration" to "no duration and no automatic-completion
   * promise" because the copy legitimately changed: `shortly` was removed and so was the
   * notification sentence.
   */
  it("promises no duration and no automatic completion", () => {
    const branch = code.slice(code.indexOf("FUNDING_CONFIRMING"), code.indexOf("FUNDING_CONFIRMING") + 900);
    expect(branch).not.toMatch(/within a few (minutes|hours)|shortly, usually/i);
    expect(branch).not.toMatch(/shortly/i);
    expect(branch).not.toMatch(/notification once it completes/i);
  });

  it("says the balance has not changed yet, and points at support", () => {
    /*
     * What replaces the promise. The customer's naira has left and the card has not moved, so the
     * two facts they need are that the balance is unchanged for now and that somebody can tell
     * them where it stands.
     */
    const branch = code.slice(code.indexOf("FUNDING_CONFIRMING"), code.indexOf("FUNDING_CONFIRMING") + 900);
    expect(branch).toMatch(/balance is unchanged for now/i);
    expect(branch).toMatch(/contact support/i);
  });
});

/*
 * The server's own two 202 messages, which are what the customer reads when a client shows the
 * response verbatim. Both promised something the platform cannot deliver on this path — one named
 * a deadline ("shortly", "within a few hours"), the other promised the balance "will update when
 * confirmation completes". A funding the issuer never identified has nothing to confirm against,
 * so it is closed by a person; neither promise can be kept, and a broken promise about a debited
 * wallet is worse than an honest unknown.
 */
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
    /*
     * `view.card`, not `updated`. This is the whole ₦NaN fix: the response body on this path
     * has no `balance` and no `currency`, so it must never be handed to the detail screen.
     */
    const branch = code.slice(code.indexOf('updated?.code === "FUNDING_CONFIRMING"'));
    expect(branch.slice(0, 700)).toMatch(
      /if \(view\.screen === "fund"\) setView\(\{ screen: "detail", card: view\.card \}\)/,
    );
  });

  it("returns from that branch, so the success path cannot also run", () => {
    /*
     * Measured from the guard forwards, not by `indexOf` over the whole file: the freeze
     * mutation contains the same `setView({ screen: "detail", card: updated })` call, so a
     * file-wide search finds that one and proves nothing about this branch.
     */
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
    /*
     * The ordinary "Card funded" toast is gated on `updated.alertsEnabled`, which is a
     * customer preference for notifications about money arriving. This message is not that:
     * it is the only thing standing between a debited wallet and an unexplained balance, and
     * it must not be suppressible by a preference.
     */
    const at = code.indexOf('updated?.code === "FUNDING_CONFIRMING"');
    const branch = code.slice(at, at + 700);
    expect(branch).toMatch(/toast\(\{/);
    expect(branch.slice(0, branch.indexOf("toast({"))).not.toMatch(/alertsEnabled/);
  });

  it("does not print a dollar figure or a 1:1 rate for a naira funding", () => {
    /*
     * `conversion` is returned for NGN too, from `passThroughNgnQuote`, where `amountUsd` IS
     * the naira figure and `effectiveRate` is 1. The old template was unconditional, so a
     * ₦5,000 top-up toasted "$5000.00 added at ₦1.00/$".
     */
    expect(code).toMatch(/updated\.currency === "USD" && updated\.conversion/);
  });
});

describe("web withdraws in the card's own currency", () => {
  const code = codeOnly(read(VIRTUAL_CARDS));

  it("sends amountNgn for a naira card and amountUsd for a dollar one", () => {
    /*
     * The route derives the unit from which field arrives (`amountUsd ?? amountNgn ?? amount`)
     * and then refuses a currency it was not expecting. Sending `amountUsd` for every card
     * meant every web naira withdrawal came back CURRENCY_MISMATCH — surfaced as a bare
     * "Failed", since this page does not special-case that code.
     */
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
    /*
     * The summary is the sentence the customer approves with their PIN. It read `Move $X` for
     * every card, putting a dollar sign on a naira amount on the one screen where the figure
     * being authorised has to be unambiguous.
     */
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
