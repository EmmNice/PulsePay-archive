/**
 * WebAuthn/Passkey step-up for the transaction PIN — the web client side.
 *
 * See `lib/webauthn.ts` and `api-server/src/webauthn.ts` for the design. The
 * short version: registering a passkey requires the current transaction PIN;
 * a verified assertion afterwards produces a single-use, scoped grant a
 * money-moving request sends as an ALTERNATIVE to the PIN.
 *
 * These tests are source-level for the parts that need a real browser
 * WebAuthn implementation this test runner does not have (the actual
 * `startRegistration`/`startAuthentication` ceremony), matching this
 * codebase's established convention for React pages with no test harness
 * (see security-messaging.test.ts, transfer-internal-account-routing.test.ts).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function read(relPath: string): string {
  return readFileSync(join(import.meta.dirname, "..", relPath), "utf8");
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("registerWebauthnCredential requires the transaction PIN", () => {
  const src = stripComments(read("lib/webauthn.ts"));

  it("sends the PIN to /api/auth/webauthn/register/verify, never checking it client-side", () => {
    const fn = src.slice(src.indexOf("export async function registerWebauthnCredential"));
    expect(fn).toContain('"/api/auth/webauthn/register/verify"');
    expect(fn).toContain("pin,");
    // No local comparison of any kind.
    expect(fn).not.toMatch(/pin\s*===/);
  });

  it("classifies a PIN-gate rejection separately from an unrelated server refusal", () => {
    const fn = src.slice(
      src.indexOf("export async function registerWebauthnCredential"),
      src.indexOf("export async function revokeWebauthnCredential"),
    );
    expect(fn).toContain("WRONG_PIN");
    expect(fn).toContain("ACCOUNT_LOCKED");
    expect(fn).toContain("PIN_SETUP_REQUIRED");
    expect(fn).toContain('isPinGateCode ? "pin_gate" : "refused"');
  });

  it("returns unsupported rather than attempting the ceremony on a browser with no WebAuthn", () => {
    const fn = src.slice(src.indexOf("export async function registerWebauthnCredential"));
    expect(fn.slice(0, 200)).toContain('if (!isWebauthnSupported()) return { ok: false, reason: "unsupported" };');
  });
});

describe("attemptWebauthnAuthorization never throws — every failure resolves to a typed result", () => {
  const src = stripComments(read("lib/webauthn.ts"));

  it("wraps the ceremony call in its own try/catch, distinct from the network call's", () => {
    const fn = src.slice(
      src.indexOf("export async function attemptWebauthnAuthorization"),
      src.indexOf("function guessDeviceLabel"),
    );
    // Two separate catches: one for the OS/browser ceremony (cancelled), one
    // for the network round trip (refused/not_enrolled).
    const catches = fn.match(/catch/g) ?? [];
    expect(catches.length).toBeGreaterThanOrEqual(2);
    expect(fn).toContain('reason: "cancelled"');
    expect(fn).toContain('reason: "not_enrolled"');
    expect(fn).toContain('reason: "refused"');
  });

  it("reads the scope from a query string, not trusted from anywhere else client-side", () => {
    const fn = src.slice(src.indexOf("export async function attemptWebauthnAuthorization"));
    expect(fn.slice(0, 400)).toContain("encodeURIComponent(scope)");
  });
});

describe("PinVerifyModal and PinConfirmSheet: passkey chrome is optional and additive", () => {
  it("PinVerifyModal accepts webauthnScope/onWebauthnAuthorized without requiring them", () => {
    const src = stripComments(read("components/PinVerifyModal.tsx"));
    expect(src).toContain("webauthnScope?: WebauthnScope");
    expect(src).toContain("onWebauthnAuthorized?: (nonce: string) => void");
  });

  it("PinVerifyModal renders WebauthnStepUpChrome only when a scope was passed", () => {
    const src = stripComments(read("components/PinVerifyModal.tsx"));
    const renderSite = src.slice(src.indexOf("{webauthnScope && ("), src.indexOf("{webauthnScope && (") + 300);
    expect(renderSite).toContain("<WebauthnStepUpChrome");
  });

  it("PinConfirmSheet accepts the identical optional props", () => {
    const src = stripComments(read("components/PinConfirmSheet.tsx"));
    expect(src).toContain("webauthnScope?: WebauthnScope");
    expect(src).toContain("onWebauthnAuthorized?: (nonce: string) => void");
  });

  it("neither component's PIN pad is gated behind webauthnScope — the PIN must remain reachable regardless", () => {
    for (const file of ["components/PinVerifyModal.tsx", "components/PinConfirmSheet.tsx"]) {
      const src = stripComments(read(file));
      // The keypad/PinInput render is not inside the `{webauthnScope && (...)}` block.
      const webauthnBlockEnd = src.indexOf("{webauthnScope && (") + src.slice(src.indexOf("{webauthnScope && (")).indexOf(")}") + 2;
      const afterBlock = src.slice(webauthnBlockEnd);
      expect(afterBlock, file).toMatch(/PinInput|grid-cols-3/);
    }
  });
});

describe("useWebauthnStepUp: the automatic attempt is gated on `enabled`", () => {
  const src = stripComments(read("hooks/useWebauthnStepUp.ts"));

  it("the effect that fires the automatic attempt checks `enabled` before the one-shot guard", () => {
    const effectStart = src.indexOf("useEffect(() => {\n    if (!enabled) return;");
    expect(effectStart).toBeGreaterThan(-1);
  });

  it("resets the one-shot guard when re-enabled, so a second sheet-open still tries a passkey", () => {
    expect(src).toContain("attempted.current = false");
  });

  it("delivers the result through a callback, never through returned state", () => {
    // A single-use grant nonce has no correct way to sit in a React state slot
    // "just in case" — see the mobile hook's identical reasoning.
    expect(src).not.toMatch(/const \[nonce, setNonce\]/);
    expect(src).toContain("onAuthorizedRef.current?.(result.nonce)");
  });
});

describe("Transfer.tsx and VirtualCards.tsx wire the grant nonce as an alternative to pin, never both required", () => {
  it("Transfer.tsx's submitTransfer spreads pin/webauthnAuthorization conditionally", () => {
    const src = stripComments(read("pages/Transfer.tsx"));
    const fn = src.slice(src.indexOf("function submitTransfer"), src.indexOf("function submitTransfer") + 1200);
    expect(fn).toContain("...(pin ? { pin } : {})");
    expect(fn).toContain("...(webauthnAuthorization ? { webauthnAuthorization } : {})");
  });

  it("Transfer.tsx wires PinVerifyModal's onWebauthnAuthorized to submitTransfer with no pin", () => {
    const src = stripComments(read("pages/Transfer.tsx"));
    expect(src).toContain("onVerified={(pin) => submitTransfer(pin)}");
    expect(src).toContain("onWebauthnAuthorized={(nonce) => submitTransfer(undefined, nonce)}");
    expect(src).toContain('webauthnScope="transfer"');
  });

  it("VirtualCards.tsx's submitPin spreads pin/webauthnAuthorization conditionally for card funding and reveal", () => {
    const src = stripComments(read("pages/VirtualCards.tsx"));
    const fn = src.slice(src.indexOf("const submitPin ="), src.indexOf("const submitPin =") + 2000);
    expect(fn).toContain("...(webauthnAuthorization ? { webauthnAuthorization } : {})");
  });

  it("VirtualCards.tsx scopes fund and reveal to their own actions, not to \"transfer\"", () => {
    /*
     * Asserted on the mapping, not on one literal expression.
     *
     * This used to pin the exact string
     * `webauthnScope={pinAction?.kind === "fund" ? "card_fund" : "card_reveal"}`,
     * which broke the moment a third `pinAction` kind was added (`set-card-pin`,
     * for the card-PIN change that web could previously never complete). The
     * behaviour worth protecting is that each action carries its OWN scope and
     * that neither borrows `"transfer"` — a grant issued for one purpose must not
     * authorise another.
     */
    const src = stripComments(read("pages/VirtualCards.tsx"));
    const at = src.indexOf("webauthnScope=");
    expect(at).toBeGreaterThan(-1);
    const expr = src.slice(at, at + 400);
    expect(expr).toContain('"card_fund"');
    expect(expr).toContain('"card_reveal"');
    expect(expr).toMatch(/kind === "fund"/);
    expect(expr).toMatch(/kind === "reveal"/);
    // The card sheet must never present a transfer-scoped grant.
    expect(expr).not.toContain('"transfer"');
  });

  it("setting a card PIN carries no passkey scope at all", () => {
    /*
     * There is no server-side WebAuthn scope for changing a card PIN, so the sheet
     * must offer no passkey shortcut for it rather than borrowing `card_fund` or
     * `transfer`. The transaction PIN is the only accepted authorisation.
     */
    const src = stripComments(read("pages/VirtualCards.tsx"));
    expect(src).toContain('kind: "set-card-pin"');
    const at = src.indexOf("webauthnScope=");
    const expr = src.slice(at, at + 400);
    expect(expr).toContain("undefined");
  });

  it("card termination's inline confirmation gets its own WebauthnStepUpChrome scoped to card_terminate", () => {
    const src = stripComments(read("pages/VirtualCards.tsx"));
    const at = src.indexOf("<WebauthnStepUpChrome");
    expect(at).toBeGreaterThan(-1);
    const call = src.slice(at, at + 300);
    expect(call).toContain('scope="card_terminate"');
    // Gated on the confirmation actually being open, not on the card sheet's mount.
    expect(call).toContain("enabled={deleteConfirm}");
  });

  it("terminateMutation accepts webauthnAuthorization as an alternative to transferPin", () => {
    const src = stripComments(read("pages/VirtualCards.tsx"));
    const fn = src.slice(src.indexOf("const terminateMutation"), src.indexOf("const terminateMutation") + 1000);
    expect(fn).toContain("webauthnAuthorization");
  });
});

describe("Security centre: the passkey row is hidden on unsupporting browsers", () => {
  it("SecurityCenter only renders the passkey row when isWebauthnSupported()", () => {
    const src = stripComments(read("pages/SecurityCenter.tsx"));
    const at = src.indexOf('data-testid="row-passkey"');
    expect(at).toBeGreaterThan(-1);
    const before = src.slice(Math.max(0, at - 400), at);
    expect(before).toContain("isWebauthnSupported()");
  });

  it("is a distinct row from Biometric login, not folded into it", () => {
    const src = stripComments(read("pages/SecurityCenter.tsx"));
    expect(src).toContain('data-testid="row-biometric"');
    expect(src).toContain('data-testid="row-passkey"');
  });
});

describe("PasskeyScreen: registering requires re-proving the PIN, revoking does not", () => {
  const src = stripComments(read("features/security/PasskeyScreen.tsx"));

  it("uses PinConfirmSheet to collect the PIN for registration, sending it, not verifying it locally", () => {
    expect(src).toContain("<PinConfirmSheet");
    expect(src).toContain("registerWebauthnCredential(pin)");
  });

  it("revoking calls revokeWebauthnCredential with no PIN prompt in front of it", () => {
    const fn = src.slice(src.indexOf("const handleRevoke ="), src.indexOf("const handleRevoke =") + 400);
    expect(fn).toContain("revokeWebauthnCredential()");
    expect(fn).not.toContain("PinConfirmSheet");
    expect(fn).not.toContain("pin");
  });
});
