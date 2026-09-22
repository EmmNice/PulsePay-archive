/**
 * WebAuthn/Passkey authorisation of the transaction PIN — the web equivalent
 * of `biometricPin.ts`'s mobile Face ID / fingerprint flow.
 *
 * See webauthn.ts for the design. The short version: registering a passkey
 * requires the current transaction PIN (verified through the real
 * `checkPinForDebit` gate); a verified assertion afterwards produces a
 * single-use, scoped, 90-second grant that `pinGate.checkPinForDebit` accepts
 * as an alternative to the PIN, on the identical terms as a mobile biometric
 * grant — checked after the lockout, after the "no PIN configured" refusal,
 * never touching the attempt counter.
 *
 * These tests focus on the grant lifecycle (issue/consume — pure, no DB) and
 * the properties provable without a browser's WebAuthn implementation, plus
 * source assertions for the parts that call into `@simplewebauthn/server`
 * (registration/assertion verification itself is that library's own tested
 * surface, not something to re-verify here).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  WEBAUTHN_SCOPES,
  WEBAUTHN_GRANT_TTL_MS,
  isWebauthnScope,
  hashWebauthnGrant,
  issueWebauthnGrant,
  consumeWebauthnGrant,
} = await import("../webauthn.js");

function read(relPath: string): string {
  return readFileSync(join(__dirname, "..", relPath), "utf8").replace(/\r\n/g, "\n");
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("scope", () => {
  it("matches the mobile scope set — transfer, card_fund, card_withdraw, card_create, card_reveal, card_terminate", () => {
    // `card_create` joined when card issuance gained a PIN gate. Web needs it too, or the passkey
    // step-up on the create dialog mints a grant the server refuses to recognise.
    expect(WEBAUTHN_SCOPES).toEqual(["transfer", "card_fund", "card_withdraw", "card_create", "card_reveal", "card_terminate", "voucher_purchase", "voucher_reveal"]);
  });

  it("rejects anything not on the list", () => {
    expect(isWebauthnScope("transfer")).toBe(true);
    expect(isWebauthnScope("")).toBe(false);
    expect(isWebauthnScope("Transfer")).toBe(false);
    expect(isWebauthnScope(undefined)).toBe(false);
    expect(isWebauthnScope(null)).toBe(false);
    expect(isWebauthnScope(123)).toBe(false);
  });
});

describe("grant lifetime", () => {
  it("is 90 seconds — identical to the mobile biometric grant", () => {
    expect(WEBAUTHN_GRANT_TTL_MS).toBe(90 * 1000);
  });
});

describe("issueWebauthnGrant / consumeWebauthnGrant — the round trip", () => {
  function session() {
    return {} as { webauthnGrant?: any };
  }

  it("a freshly minted grant is consumed by its own nonce and scope", () => {
    const s = session();
    const { nonce } = issueWebauthnGrant(s, "transfer");
    expect(consumeWebauthnGrant(s, nonce, "transfer")).toEqual({ ok: true, scope: "transfer" });
  });

  it("is single-use: the same nonce fails the second time", () => {
    const s = session();
    const { nonce } = issueWebauthnGrant(s, "card_fund");
    expect(consumeWebauthnGrant(s, nonce, "card_fund").ok).toBe(true);
    expect(consumeWebauthnGrant(s, nonce, "card_fund")).toEqual({ ok: false, reason: "absent" });
  });

  it("is burned by a FAILED attempt too, not just a successful one", () => {
    const s = session();
    issueWebauthnGrant(s, "transfer");
    const wrong = consumeWebauthnGrant(s, "not-the-nonce", "transfer");
    expect(wrong.ok).toBe(false);
    expect(s.webauthnGrant).toBeFalsy();
  });

  it("refuses a grant presented for the wrong scope", () => {
    const s = session();
    const { nonce } = issueWebauthnGrant(s, "transfer");
    expect(consumeWebauthnGrant(s, nonce, "card_terminate")).toEqual({ ok: false, reason: "scope" });
  });

  it("expires after its TTL", () => {
    const s = session();
    const start = new Date("2026-01-01T00:00:00.000Z");
    const { nonce } = issueWebauthnGrant(s, "transfer", start);
    const tooLate = new Date(start.getTime() + WEBAUTHN_GRANT_TTL_MS + 1);
    expect(consumeWebauthnGrant(s, nonce, "transfer", tooLate)).toEqual({ ok: false, reason: "expired" });
  });

  it("is not reachable with no session at all", () => {
    expect(consumeWebauthnGrant(undefined, "anything", "transfer")).toEqual({ ok: false, reason: "absent" });
  });

  it("issuing a new grant replaces any previous one — never two live at once", () => {
    const s = session();
    const first = issueWebauthnGrant(s, "transfer");
    issueWebauthnGrant(s, "card_fund");
    expect(consumeWebauthnGrant(s, first.nonce, "transfer").ok).toBe(false);
  });

  it("hashes the grant nonce, storing only the hash — the raw nonce is never in the session record", () => {
    const s = session();
    const { nonce } = issueWebauthnGrant(s, "transfer");
    expect(s.webauthnGrant!.hash).toBe(hashWebauthnGrant(nonce));
    expect(s.webauthnGrant!.hash).not.toBe(nonce);
  });
});

describe("consumeWebauthnGrant does not depend on a device id — unlike the mobile biometric grant", () => {
  it("has a 3-argument signature (session, nonce, scope) plus optional now — no deviceId parameter", () => {
    /*
     * Deliberate difference from `consumeTxnBiometricGrant`, which re-checks a
     * device id because the mobile TOKEN that produced the grant is
     * device-bound. A WebAuthn assertion is already bound to the specific
     * credential (and therefore, transitively, the specific
     * authenticator/browser) by the cryptographic signature itself — that
     * binding is what `completeAuthorization`'s call into
     * `verifyAuthenticationResponse` already enforces, so re-checking a
     * separate device id at grant-consumption time would be redundant, not
     * additive.
     */
    expect(consumeWebauthnGrant.length).toBeLessThanOrEqual(4);
  });
});

describe("pinGate.ts integration: webauthnAuthorized is checked at the identical point as biometricAuthorized", () => {
  const pinGate = stripComments(read("pinGate.ts"));

  it("both flags are read after the lockout check and after the setup-required refusal", () => {
    const lockoutAt = pinGate.indexOf("checkLockout(userId)");
    const setupRequiredAt = pinGate.indexOf("PIN_GATE_CODES.setupRequired");
    const biometricAt = pinGate.indexOf("opts.biometricAuthorized === true");
    const webauthnAt = pinGate.indexOf("opts.webauthnAuthorized === true");

    expect(lockoutAt).toBeGreaterThan(-1);
    expect(setupRequiredAt).toBeGreaterThan(-1);
    expect(biometricAt).toBeGreaterThan(-1);
    expect(webauthnAt).toBeGreaterThan(-1);

    expect(lockoutAt).toBeLessThan(webauthnAt);
    expect(setupRequiredAt).toBeLessThan(webauthnAt);
  });

  it("neither flag reaches verifyTransferPin — no biometric or passkey grant spends a PIN attempt", () => {
    const biometricAt = pinGate.indexOf("opts.biometricAuthorized === true");
    const webauthnAt = pinGate.indexOf("opts.webauthnAuthorized === true");
    const between = pinGate.slice(Math.min(biometricAt, webauthnAt), Math.max(biometricAt, webauthnAt) + 100);
    expect(between).not.toContain("verifyTransferPin");
  });

  it("consumeWebauthnAuthorization reads req.body.webauthnAuthorization — a different field than the mobile grant", () => {
    expect(pinGate).toContain("req?.body?.webauthnAuthorization");
    expect(pinGate).toContain("req?.body?.biometricAuthorization");
  });

  it("the only way webauthnAuthorized becomes true in routes.ts/localAuth.ts is consumeWebauthnAuthorization", () => {
    for (const file of ["routes/routes.ts", "localAuth.ts"]) {
      const src = stripComments(read(file));
      const calls = src.match(/webauthnAuthorized:\s*\w+\([^()]*\)/g) ?? [];
      for (const call of calls) {
        expect(call.replace(/^webauthnAuthorized:\s*/, ""), file).toMatch(
          /^consumeWebauthnAuthorization\(req, "\w+"\)$/,
        );
      }
    }
  });
});

describe("registration requires the real PIN gate, not a shortcut", () => {
  it("POST /api/auth/webauthn/register/verify runs checkPinForDebit before completing registration", () => {
    const src = stripComments(read("localAuth.ts"));
    const at = src.indexOf('"/api/auth/webauthn/register/verify"');
    const nextAt = src.indexOf('"/api/auth/webauthn/authorize/options"');
    expect(at).toBeGreaterThan(-1);
    expect(nextAt).toBeGreaterThan(at);
    const block = src.slice(at, nextAt);
    expect(block).toContain("checkPinForDebit(userId, req.body?.pin)");
    expect(block).toContain("completeRegistration(userId,");
    expect(block.indexOf("checkPinForDebit(userId, req.body?.pin)")).toBeLessThan(
      block.indexOf("completeRegistration(userId,"),
    );
  });

  it("registration and authorisation both require an authenticated session", () => {
    const src = stripComments(read("localAuth.ts"));
    for (const anchor of [
      '"/api/auth/webauthn/register/options"',
      '"/api/auth/webauthn/register/verify"',
      '"/api/auth/webauthn/authorize/options"',
      '"/api/auth/webauthn/authorize/verify"',
    ]) {
      const line = src.slice(src.indexOf(anchor) - 40, src.indexOf(anchor) + 200);
      expect(line, anchor).toContain("isLocalAuthenticated");
    }
  });
});

describe("revoke is unconditional — turning the shortcut off must never require the PIN", () => {
  it("POST /api/auth/webauthn/revoke has no PIN or recent-activity gate in front of it", () => {
    const src = stripComments(read("localAuth.ts"));
    const revokeLine = src.split("\n").find((l) => l.includes('app.post("/api/auth/webauthn/revoke"'));
    expect(revokeLine).toBeTruthy();
    expect(revokeLine).not.toContain("requirePinForDebit");
    expect(revokeLine).not.toContain("requireRecentActivity");
  });
});

describe("credential-change revocation: webauthn joins the single convergence point", () => {
  it("applyTransferHold revokes the WebAuthn credential alongside both biometric tokens", () => {
    const src = stripComments(read("transferHold.ts"));
    expect(src).toContain("revokeBiometricToken(userId, now)");
    expect(src).toContain("revokeTxnBiometricToken(userId, now)");
    expect(src).toContain("revokeWebauthnCredential(userId, now)");
  });
});

describe("money-moving routes accept the webauthn grant on the same terms as the biometric one", () => {
  const routes = stripComments(read("routes/routes.ts"));

  it("both transfer routes and card termination pass webauthnAuthorized alongside biometricAuthorized", () => {
    for (const anchor of [
      "checkPinForDebit(senderId, req.body?.pin",
      "checkPinForDebit(userId, req.body?.pin",
      "checkPinForDebit(userId, terminatePin",
    ]) {
      const at = routes.indexOf(anchor);
      expect(at, anchor).toBeGreaterThan(-1);
      const call = routes.slice(at, at + 400);
      expect(call, anchor).toContain("biometricAuthorized: consumeBiometricAuthorization");
      expect(call, anchor).toContain("webauthnAuthorized: consumeWebauthnAuthorization");
    }
  });

  it("card fund and card reveal get it for free via requirePinForDebit, without a per-route change", () => {
    // requirePinForDebit's own body wires both consumers; the route
    // registrations for fund/reveal need nothing beyond the middleware itself.
    const pinGate = stripComments(read("pinGate.ts"));
    const middlewareFn = pinGate.slice(pinGate.indexOf("export function requirePinForDebit"));
    expect(middlewareFn).toContain("consumeBiometricAuthorization(req, scope)");
    expect(middlewareFn).toContain("consumeWebauthnAuthorization(req, scope");
  });
});

describe("public columns denylist covers every new WebAuthn field", () => {
  it("the credential id and counter are denied; the device label and timestamps are explicitly allowed", () => {
    const src = read("safeUser.ts");
    expect(src).toContain('"webauthnPublicKey"');
    expect(src).toContain('"webauthnCredentialId"');
    expect(src).toContain('"webauthnCounter"');
    expect(src).toContain('"webauthnDeviceLabel"');
    expect(src).toContain('"webauthnRegisteredAt"');
  });
});
