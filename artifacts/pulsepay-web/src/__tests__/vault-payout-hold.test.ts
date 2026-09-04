/**
 * The vault page after withdrawals stopped being instant, on both clients.
 *
 * ## Why source assertions
 *
 * Every property here is a property of a React tree and of the copy inside it. No unit test of a
 * pure function reaches them, and each one, if lost, either hides money from its owner or offers
 * an action that cannot work:
 *
 *   - A withdrawal now leaves the vault reading ₦0.00 for thirty minutes with the wallet
 *     unchanged. If the in-flight panel is not rendered, the page shows savings that appear to
 *     have vanished — the exact complaint the hold was built to answer, from the other side.
 *   - The Cancel button IS the anti-fraud control. If it is gated on anything other than the
 *     server's own `cancellable`, a browser with a fast clock hides it while the money is still
 *     recoverable.
 *   - A vault mid-withdrawal has `is_broken = true`, the same flag that dims and disables a closed
 *     vault. If that exception is lost, the one row a customer urgently needs to open is inert.
 *
 * ## Why it also asserts on the mobile source
 *
 * Cross-package, like `transfer-account-resolution.test.ts` and `cardWebMobileParity.test.ts`
 * already are. A vault is one product and the two apps disagreeing about it is what produced the
 * reported bug: web quietly filtered broken vaults out of its totals and looked correct, while
 * mobile rendered the same stale figure and looked broken. Pinning both here means neither can
 * drift without a failing test in a package somebody actually runs.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Comments stripped, so prose about a behaviour cannot satisfy an assertion about it. */
const code = (p: string) =>
  readFileSync(join(__dirname, "..", "..", p), "utf8")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

const WEB_VAULT = code("src/pages/Vault.tsx");
const MOBILE = (p: string) =>
  readFileSync(join(__dirname, "..", "..", "..", "pulsepay-mobile", p), "utf8")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("web: a withdrawal in flight is visible", () => {
  it("fetches the payout list", () => {
    expect(WEB_VAULT).toMatch(/\/api\/vault\/payouts/);
  });

  it("polls it, so the countdown moves and the panel clears itself", () => {
    // Otherwise a customer has to reload the page to find out whether their savings still exist.
    expect(WEB_VAULT).toMatch(/refetchInterval/);
  });

  it("renders a panel for it on the list AND on the vault's own card", () => {
    // Two mount points: the list is where they land, the card is where they go to act.
    const mounts = WEB_VAULT.match(/<PayoutPanel/g) ?? [];
    expect(mounts.length).toBeGreaterThanOrEqual(2);
  });

  it("labels the vault Withdrawing rather than Closed", () => {
    /*
     * `is_broken = true` and `saved_amount = 0` is byte-for-byte what a vault paid out weeks ago
     * looks like. One is finished; the other is minutes from finishing and can still be stopped.
     */
    expect(WEB_VAULT).toMatch(/label: "Withdrawing"/);
    expect(WEB_VAULT).toMatch(/statusLabel\(v, !!pending\)/);
  });

  it("keeps a vault with a payout in flight tappable", () => {
    // The flag that dims a closed vault is the same one a withdrawal sets, so without the
    // exception the row a customer needs to open to cancel is greyed out and inert.
    expect(WEB_VAULT).toMatch(/!v\.isBroken \|\| pending/);
  });

  it("hides Withdraw and Add Funds while one is already in flight", () => {
    // Both would be refused by the server — the deposit and withdraw paths require an unbroken
    // vault — so offering them produces nothing but an error toast.
    expect(WEB_VAULT).toMatch(/!v\.isBroken && !pending/);
  });
});

describe("web: cancelling is the server's decision, not the browser's", () => {
  it("only offers Cancel when the server said the payout is cancellable", () => {
    /*
     * Deriving this from `availableAt` against the browser clock shows a button the server will
     * refuse (clock behind) or hides one that would have worked (clock ahead). The second costs
     * the customer their principal in the one scenario this exists for.
     */
    expect(WEB_VAULT).toMatch(/payout\.cancellable \?/);
  });

  it("posts to the cancel route and refetches the list on both outcomes", () => {
    /*
     * On failure too: "the window has closed" is a state, not a retryable error, and the button
     * must disappear rather than invite another attempt at something that can no longer work.
     */
    expect(WEB_VAULT).toMatch(/\/api\/vault\/payouts\/\$\{payoutId\}\/cancel/);
    const cancel = WEB_VAULT.slice(
      WEB_VAULT.indexOf("const cancelMutation"),
      WEB_VAULT.indexOf("const PayoutPanel"),
    );
    expect(cancel).toMatch(/onSuccess/);
    expect(cancel).toMatch(/onError/);
    expect((cancel.match(/\/api\/vault\/payouts"/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("says no penalty is charged, because none is", () => {
    // Cancelling restores the gross principal. A customer who fears losing 2.5% to undo a
    // withdrawal they did not make will hesitate, and hesitation is what the window cannot afford.
    expect(WEB_VAULT).toMatch(/No penalty is charged/);
  });
});

describe("web: the withdrawal is no longer described as instant", () => {
  it("states the hold before the customer confirms", () => {
    // Confirming is agreeing to both the amount AND when it arrives. The second used to be
    // "immediately" without anybody having to say so.
    expect(WEB_VAULT).toMatch(/holdMinutes/);
    expect(WEB_VAULT).toMatch(/settlementNote/);
  });

  it("no longer claims the money was credited", () => {
    /*
     * The old success toast said "credited to your wallet", which is now false for thirty
     * minutes — a promise about a balance that will not change until long after the toast is gone.
     */
    expect(WEB_VAULT).not.toMatch(/credited to your wallet/);
    expect(WEB_VAULT).toMatch(/Withdrawal on its way/);
  });

  it("prefers the server's wording for the delay over its own", () => {
    // So the minutes in this toast, in the email and in the settlement job cannot be three
    // different numbers.
    expect(WEB_VAULT).toMatch(/settlement\?\.message/);
  });
});

describe("both clients can actually satisfy the vault PIN gate", () => {
  /*
   * ## A live regression, found while building the hold
   *
   * `POST /api/vault/:id/withdraw` was put behind `requirePinForDebit` because it used to accept a
   * session token alone — anyone holding one could empty every vault on the account, so a stolen
   * unlocked phone was enough. That gate is right.
   *
   * But the middleware reads `req.body.pin`, and the web page passed `undefined` as its body. So
   * from the moment the gate landed, EVERY withdrawal from the web app was refused with
   * `PIN_REQUIRED` and surfaced as a generic "Withdrawal failed" toast — which reads as our
   * server being broken rather than as a security step the customer could have completed. Their
   * savings were unreachable on web.
   *
   * This is precisely the asymmetry `bills-pin-step-up.test.ts` was written about: four bill
   * routes were hardened server-side and four screens were left unable to pass. The server side
   * had tests; nothing asserted a client could get through. So both halves are pinned here.
   */
  const WEB_WITHDRAW = WEB_VAULT.slice(
    WEB_VAULT.indexOf("const withdrawMutation"),
    WEB_VAULT.indexOf("/* ── WITHDRAWAL SCREEN ── */") + 1 || undefined,
  );

  it("web SENDS a pin with the withdrawal", () => {
    expect(WEB_WITHDRAW).toMatch(/auth\.pin \? \{ pin: auth\.pin \}/);
  });

  it("web does not send an undefined body, which is what broke it", () => {
    expect(WEB_VAULT).not.toMatch(/vault\/\$\{id\}\/withdraw`, undefined/);
  });

  it("web mounts a PIN modal on the withdrawal, not just a Confirm button", () => {
    expect(WEB_VAULT).toMatch(/<PinVerifyModal/);
    expect(WEB_VAULT).toMatch(/setWithdrawPinOpen\(true\)/);
  });

  it("web offers passkey step-up on the same scope the bill flows use", () => {
    // So a customer with a registered passkey never types a PIN to retrieve their own savings.
    expect(WEB_VAULT).toMatch(/webauthnScope="transfer"/);
    expect(WEB_VAULT).toMatch(/onWebauthnAuthorized/);
  });

  it("web keeps a wrong PIN on the keypad instead of reporting a failed withdrawal", () => {
    // Nothing was claimed and nothing moved, so a failure receipt would be both wrong and
    // alarming when the subject is somebody's savings.
    expect(WEB_WITHDRAW).toMatch(/WRONG_PIN/);
    expect(WEB_WITHDRAW).toMatch(/PIN_REQUIRED/);
    expect(WEB_WITHDRAW).toMatch(/PIN_SETUP_REQUIRED/);
    expect(WEB_WITHDRAW).toMatch(/ACCOUNT_LOCKED/);
  });

  it("mobile sends a pin with the withdrawal too", () => {
    const detail = MOBILE("app/vault-detail.tsx");
    expect(detail).toMatch(/withdraw`,\s*\{ pin \}/);
  });
});

describe("mobile matches, because a vault is one product", () => {
  const detail = MOBILE("app/vault-detail.tsx");
  const create = MOBILE("app/vault-create.tsx");

  it("shows the in-flight payout and can cancel it", () => {
    expect(detail).toMatch(/\/api\/vault\/payouts/);
    expect(detail).toMatch(/cancel/);
    expect(detail).toMatch(/pending\.cancellable \?/);
  });

  it("quotes the withdrawal from the server, like web always has", () => {
    /*
     * Mobile computed nothing and asked for an AMOUNT the server ignores — it always breaks the
     * vault and pays out everything. Withdrawing ₦500 from a ₦10,000 locked vault emptied it and
     * charged a penalty on the full ₦10,000.
     */
    expect(detail).toMatch(/withdraw-preview/);
    expect(detail).not.toMatch(/withdrawAmount/);
  });

  it("can create a locked vault at all", () => {
    /*
     * `lockDays` was never sent, so every vault a mobile customer created was flexible. The
     * early-break penalty — the thing that makes a vault more than a second wallet — could not
     * apply to a single one of them.
     */
    expect(create).toMatch(/lockDays/);
  });

  it("states the same penalty rate as web", () => {
    expect(WEB_VAULT).toMatch(/EARLY_BREAK_RATE_COPY = "2\.5%"/);
    expect(MOBILE("lib/vaultLogic.ts")).toMatch(/EARLY_BREAK_RATE_COPY = '2\.5%'/);
  });
});
