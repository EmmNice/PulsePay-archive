import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
    expect(WEB_VAULT).toMatch(/refetchInterval/);
  });

  it("renders a panel for it on the list AND on the vault's own card", () => {
    const mounts = WEB_VAULT.match(/<PayoutPanel/g) ?? [];
    expect(mounts.length).toBeGreaterThanOrEqual(2);
  });

  it("labels the vault Withdrawing rather than Closed", () => {
    expect(WEB_VAULT).toMatch(/label: "Withdrawing"/);
    expect(WEB_VAULT).toMatch(/statusLabel\(v, !!pending\)/);
  });

  it("keeps a vault with a payout in flight tappable", () => {
    expect(WEB_VAULT).toMatch(/!v\.isBroken \|\| pending/);
  });

  it("hides Withdraw and Add Funds while one is already in flight", () => {
    expect(WEB_VAULT).toMatch(/!v\.isBroken && !pending/);
  });
});

describe("web: cancelling is the server's decision, not the browser's", () => {
  it("only offers Cancel when the server said the payout is cancellable", () => {
    expect(WEB_VAULT).toMatch(/payout\.cancellable \?/);
  });

  it("posts to the cancel route and refetches the list on both outcomes", () => {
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
    expect(WEB_VAULT).toMatch(/No penalty is charged/);
  });
});

describe("web: the withdrawal is no longer described as instant", () => {
  it("states the hold before the customer confirms", () => {
    expect(WEB_VAULT).toMatch(/holdMinutes/);
    expect(WEB_VAULT).toMatch(/settlementNote/);
  });

  it("no longer claims the money was credited", () => {
    expect(WEB_VAULT).not.toMatch(/credited to your wallet/);
    expect(WEB_VAULT).toMatch(/Withdrawal on its way/);
  });

  it("prefers the server's wording for the delay over its own", () => {
    expect(WEB_VAULT).toMatch(/settlement\?\.message/);
  });
});

describe("both clients can actually satisfy the vault PIN gate", () => {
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
    expect(WEB_VAULT).toMatch(/webauthnScope="transfer"/);
    expect(WEB_VAULT).toMatch(/onWebauthnAuthorized/);
  });

  it("web keeps a wrong PIN on the keypad instead of reporting a failed withdrawal", () => {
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
    expect(detail).toMatch(/withdraw-preview/);
    expect(detail).not.toMatch(/withdrawAmount/);
  });

  it("can create a locked vault at all", () => {
    expect(create).toMatch(/lockDays/);
  });

  it("states the same penalty rate as web", () => {
    expect(WEB_VAULT).toMatch(/EARLY_BREAK_RATE_COPY = "2\.5%"/);
    expect(MOBILE("lib/vaultLogic.ts")).toMatch(/EARLY_BREAK_RATE_COPY = '2\.5%'/);
  });
});
