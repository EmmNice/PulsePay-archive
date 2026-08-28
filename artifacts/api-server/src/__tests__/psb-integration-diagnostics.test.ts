/**
 * The two 9PSB diagnostics, and the properties that make them safe to ship.
 *
 * Both exist because 9PSB asked us for something we could not otherwise produce, and
 * both touch something dangerous — one calls a provider endpoint that opens real
 * wallets, the other mints a credential. So the guards are the point, not the feature.
 *
 * Source-level assertions. These are Express handlers wired into a 5,000-line route
 * file with session auth, and standing that up in-process would test the harness rather
 * than the guard. What must not regress here is structural — which middleware is
 * attached, which field is absent from a request body, and what never reaches a log — and
 * that is exactly what source text can pin.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");

/** The source of one route registration, from its path literal to the next one. */
function route(pathLiteral: string): string {
  const at = ROUTES.indexOf(`"${pathLiteral}"`);
  expect(at, `route ${pathLiteral} not registered`).toBeGreaterThan(-1);
  // Far enough to cover the handler without depending on brace matching.
  return ROUTES.slice(at, at + 6000);
}

describe("open_wallet gender probe", () => {
  const body = route("/api/admin/diag/psb/open-wallet-gender-probe");

  it("is super-admin only AND sandbox only", () => {
    /*
     * `open_wallet` opens a real wallet at the provider. Admin alone is not a high enough
     * bar, and neither guard is sufficient by itself: super-admin without the test-mode
     * gate would leave this callable on production, and the test-mode gate without
     * super-admin would let any admin call a provider endpoint with a BVN.
     */
    expect(body).toContain("isAuthenticated");
    expect(body).toContain("isSuperAdminMiddleware");
    expect(body).toContain("psbIdentityDiagGuard");
  });

  it("sends gender EXACTLY as given, or omits the key entirely", () => {
    /*
     * The probe originally always omitted `gender`, because the open question was whether
     * the field was mandatory at all. 9PSB have now confirmed it is, so the question
     * changed: which VALUES do they accept? Their spec says 0 = Male, 1 = Female, and we
     * suspect their validator treats the integer 0 as a missing field — which would
     * reject every male customer while females succeed.
     *
     * Two properties matter for that experiment to be valid:
     *
     *  1. The value must NOT be normalised through `toPsbGender`, which would map "M",
     *     "0" and 0 all onto the same integer and make the variants indistinguishable.
     *  2. An unsupplied gender must omit the KEY, not send null or "" — otherwise
     *     "omitted" and "empty" get conflated and a rejection proves nothing.
     */
    const payload = body.slice(body.indexOf("const body: Record<string, unknown> = {"));
    const decl = payload.slice(0, payload.indexOf("};"));
    expect(decl).toContain("transactionTrackingRef: trackingRef");
    // Conditional spread: present only when asked for, and passed through untouched.
    expect(decl).toContain("...(genderSupplied ? { gender: rawGender } : {})");
    expect(decl).not.toContain("toPsbGender");

    // "Supplied" must exclude undefined, null AND empty string.
    expect(body).toContain("rawGender !== undefined");
    expect(body).toContain("rawGender !== null");
    expect(body).toContain('rawGender !== ""');
  });

  it("reports the JSON type of the gender it sent", () => {
    /*
     * `{"gender":0}` and `{"gender":"0"}` are different claims, and the distinction is
     * the entire point. A result that said only "we sent 0" would leave 9PSB unable to
     * tell which of the two we mean — and it is the one question we are asking them.
     */
    expect(body).toContain("jsonType: typeof rawGender");
    expect(body).toContain("onTheWire: JSON.stringify(rawGender)");
  });

  it("marks its tracking reference as a probe so a created wallet is identifiable", () => {
    // If 9PSB DO accept a gender-less request, a sandbox wallet exists. Both sides need
    // to be able to tell it apart from a real customer's provisioning.
    expect(body).toContain("GENDERPROBE");
  });

  it("takes the BVN from the request, never from a customer row", () => {
    /*
     * Reading a BVN out of the database would let an operator point a
     * deliberately-invalid provider call at a real customer — and, if 9PSB accepted it,
     * open a stray wallet against their identity that our own records would not know
     * about.
     */
    expect(body).toContain("req.body ?? {}");
    expect(body).not.toContain("decryptPii");
    expect(body).not.toMatch(/from\(users\)/);
  });

  it("requires an 11-digit BVN and a dd/MM/yyyy date, rather than forwarding junk", () => {
    expect(body).toMatch(/\/\^\\d\{11\}\$\//);
    expect(body).toContain("BVN_REQUIRED");
    expect(body).toContain("DOB_REQUIRED");
  });

  it("writes nothing to our database", () => {
    // A wallet created here is 9PSB's alone. Recording it would be a real provisioning
    // performed by a diagnostic, which is the one outcome that would make this unsafe.
    expect(body).not.toContain("createVirtualAccount");
    expect(body).not.toMatch(/db\.(insert|update)\(/);
  });

  it("scrubs the provider response and reports field names only", () => {
    // The request carries a BVN, a date of birth, a name and an address. None of them
    // belongs in a response an operator will paste into an email to the provider.
    expect(body).toContain("scrubProviderMessage");
    expect(body).toContain("sentFields: Object.keys(body)");
  });

  it("decides 'accepted' the same way the rest of the system reads a 9PSB success", () => {
    /*
     * `waasRequest` treats status SUCCESS or responseCode 00/0 as success. If this verdict
     * used a different rule it could report "9PSB accepted it" for an envelope the real
     * client would have thrown on — and that verdict is what would justify removing the
     * gender requirement for real customers.
     */
    expect(body).toContain('status === "SUCCESS"');
    expect(body).toContain('responseCode === "00"');
    expect(body).toContain("providerAccepted");
  });
});

describe("the reconstructed payload cannot drift from the real one", () => {
  const body = route("/api/admin/diag/psb/open-wallet-payload/:userId");
  const PSB_WAAS = fs.readFileSync(path.join(SRC, "psb-waas.ts"), "utf8");

  /** The mandatory fields of the real request, read from the provider interface. */
  const requiredOpenWalletFields = (() => {
    const at = PSB_WAAS.indexOf("export interface OpenWalletParams {");
    expect(at, "OpenWalletParams not found").toBeGreaterThan(-1);
    const decl = PSB_WAAS.slice(at, PSB_WAAS.indexOf("\n}", at));
    return [...decl.matchAll(/^\s{2}(\w+):\s/gm)].map((m) => m[1]);
  })();

  it("shows every mandatory field of the real request", () => {
    /*
     * This is the whole risk of a reconstruction: it is a SECOND implementation of the
     * payload, and if it diverges we hand 9PSB a document that does not describe what we
     * actually send. Debugging then proceeds from a false premise on both sides.
     *
     * Derived from `OpenWalletParams` rather than hardcoded, so adding a field to the real
     * request fails this test until the diagnostic shows it too.
     */
    expect(requiredOpenWalletFields.length).toBeGreaterThan(8);
    const payloadBlock = body.slice(body.indexOf("payload: {"));
    const shown = payloadBlock.slice(0, payloadBlock.indexOf("\n          },"));
    for (const field of requiredOpenWalletFields) {
      /*
       * `field:` or bare `field,` — shorthand property syntax is a legitimate way to
       * write it, and an assertion that only accepted the explicit form would fail on
       * correct code, which is the kind of test that gets deleted rather than fixed.
       */
      expect(shown, `payload is missing ${field}`).toMatch(
        new RegExp(`\\b${field}\\s*[:,]`),
      );
    }
  });

  it("applies the SAME conversions as the real path, not its own", () => {
    /*
     * `toPsbDateOfBirth` and `toPsbGender` are the functions the live provisioning path
     * uses. Re-deriving the format here — even correctly, today — would be a copy that can
     * fall out of step, and the format is precisely what 9PSB is being asked to confirm.
     */
    expect(body).toContain("toPsbDateOfBirth(");
    expect(body).toContain("toPsbGender(");
  });

  it("derives the tracking reference identically to provisionPsbWallet", () => {
    // The ref is what lets 9PSB find the attempt in their own logs. If ours differs from
    // the one actually sent, we send them looking for something that never existed.
    const expression = 'replace(/[^a-zA-Z0-9]/g, "").slice(0, 20).toUpperCase()';
    expect(body).toContain(expression);
    // And the live path must still build it the same way.
    const provisioning = ROUTES.slice(ROUTES.indexOf("const provisionRef ="));
    expect(provisioning.slice(0, 200)).toContain(expression);
  });

  it("makes no provider call", () => {
    /*
     * The reason this endpoint is safe on an already-provisioned customer. 9PSB key wallets
     * on the BVN and answer "a wallet already exists" when one is open, so replaying
     * open_wallet for a verified customer would return a duplicate error and reveal nothing
     * about gender validation — while risking a stray wallet if it succeeded.
     */
    expect(body).not.toContain("rawWaasCall");
    expect(body).not.toContain("openWallet(");
    expect(body).not.toContain("PaymentService");
  });

  it("reports whether our own code would stop the request before 9PSB sees it", () => {
    /*
     * The distinction this whole investigation turned on. "9PSB rejected us" and "we never
     * called 9PSB" produce the same customer-visible outcome — a verified customer with no
     * account number — and only one of them is 9PSB's to fix.
     */
    expect(body).toContain("wouldSendToProvider");
    expect(body).toContain("blockedBy");
  });

  it("masks identity values for anyone other than the administrator themselves", () => {
    // The payload holds a BVN, a date of birth, an address and a phone number.
    expect(body).toContain("const isSelf = req.user?.id === userId");
    expect(body).toContain("if (isSelf) return s;");
  });

  it("does not mask the tracking reference, which 9PSB needs to look the attempt up", () => {
    const payloadBlock = body.slice(body.indexOf("payload: {"));
    const line = payloadBlock.slice(payloadBlock.indexOf("transactionTrackingRef:"));
    expect(line.slice(0, 60)).toContain("provisionRef");
    expect(line.slice(0, 60)).not.toContain("mask(");
  });
});

describe("webhook credential generator", () => {
  const body = route("/api/admin/diag/psb/webhook-credential");

  it("is super-admin only", () => {
    expect(body).toContain("isAuthenticated");
    expect(body).toContain("isSuperAdminMiddleware");
  });

  it("generates from a cryptographic source, not Math.random", () => {
    expect(body).toContain("randomBytes(24)");
    expect(body).not.toContain("Math.random");
  });

  it("uses base64url so the credential cannot break the Authorization header", () => {
    /*
     * The value travels as `Authorization: Basic base64(user:pass)`. A colon in the
     * password corrupts the split on any server that parses it naively — possibly
     * theirs — and there is no entropy cost to excluding punctuation at 192 bits.
     */
    expect(body).toContain('toString("base64url")');
  });

  it("reports only whether the current credential EXISTS, never its value", () => {
    /*
     * The distinction that makes this endpoint safe: it mints a new secret, it does not
     * reveal the configured one. An endpoint that echoed PSB_WEBHOOK_PASSWORD back to a
     * browser would be a far worse idea than one that generates a replacement.
     */
    expect(body).toContain("Boolean(process.env.PSB_WEBHOOK_USERNAME)");
    expect(body).toContain("Boolean(process.env.PSB_WEBHOOK_PASSWORD)");

    const handler = body.slice(0, body.indexOf("nextSteps"));
    // The env vars must appear ONLY inside a Boolean() presence test.
    for (const m of handler.matchAll(/process\.env\.PSB_WEBHOOK_\w+/g)) {
      const before = handler.slice(Math.max(0, m.index! - 8), m.index!);
      expect(before, `${m[0]} is read outside a Boolean() presence check`).toContain("Boolean(");
    }
  });

  it("never logs or persists the generated password", () => {
    /*
     * A secret in a log line is a secret in every log aggregator, backup and support
     * screenshot for as long as retention lasts. It is returned once, over the authed
     * response, and nowhere else.
     */
    expect(body).not.toMatch(/console\.\w+\([^)]*password/i);
    expect(body).not.toMatch(/db\.(insert|update)\(/);
    expect(body).not.toContain("logSecurityEvent");
  });

  it("derives the URL from the live request rather than a configured host", () => {
    /*
     * The host we hand 9PSB should be the one that demonstrably works — the one this
     * admin just reached the panel on. A hardcoded or env-derived host is how a webhook
     * ends up registered against a domain that no longer serves traffic.
     */
    expect(body).toContain('req.get("x-forwarded-host")');
    expect(body).toContain("/api/webhooks/psb");
  });

  it("tells the operator to ask 9PSB for their callback source IPs", () => {
    /*
     * Our endpoint is IP-restricted AHEAD of Basic auth, and that allowlist fails closed.
     * Sending 9PSB a working credential while their IPs are unknown produces callbacks
     * rejected before the credential is ever examined — which looks exactly like a
     * broken credential and would waste a round trip with their team.
     */
    expect(body).toMatch(/source IP addresses/i);
  });
});
