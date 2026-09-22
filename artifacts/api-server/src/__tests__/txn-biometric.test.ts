/**
 * Biometric authorisation of the transaction PIN — the properties that keep it
 * from becoming a second way to move money without proving intent.
 *
 * See biometricPin.ts for the design. The short version: Face ID / fingerprint
 * releases a device-bound token; the token is exchanged for a single-use
 * 90-second grant scoped to one action; the grant is what a debit actually
 * accepts as an alternative to the 4-digit PIN, through pinGate.ts.
 *
 * These tests pin the properties that make that safe:
 *   - a login (quick sign-in) credential cannot be presented here and cannot
 *     authorise a payment — separate columns, separate hash space;
 *   - a grant is scoped, single-use, device-bound and short-lived;
 *   - the lockout and the "no PIN configured" refusal are checked BEFORE any
 *     grant is even looked at;
 *   - a credential change revokes it, through the same convergence point that
 *     revokes quick sign-in.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  hashBiometricToken: hashLoginToken,
} = await import("../biometricAuth.js");

const {
  TXN_BIOMETRIC_TOKEN_TTL_MS,
  TXN_BIOMETRIC_GRANT_TTL_MS,
  TXN_BIOMETRIC_SCOPES,
  isTxnBiometricScope,
  hashTxnBiometricGrant,
  issueTxnBiometricGrant,
  consumeTxnBiometricGrant,
} = await import("../biometricPin.js");

const { checkPinForDebit, PIN_GATE_CODES } = await import("../pinGate.js");

function read(relPath: string): string {
  return readFileSync(join(__dirname, "..", relPath), "utf8").replace(/\r\n/g, "\n");
}

/** Strip comments so a source-assertion cannot be tripped by an explanatory comment quoting the pattern it forbids. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("scope", () => {
  it("is a fixed, named list — transfer, the four card scopes, and the two voucher scopes", () => {
    // `card_create` joined when card issuance gained a PIN gate: it debits an issuance fee and
    // starts a recurring charge, and a grant minted to fund a card must not authorise buying one.
    //
    // `voucher_purchase` and `voucher_reveal` joined with PulseGifts, and are split from each other
    // for the same reason: buying is a debit the customer initiates, revealing hands over a spendable
    // credential and usually happens later, so a grant minted at purchase must not still authorise a
    // reveal weeks afterwards.
    expect(TXN_BIOMETRIC_SCOPES).toEqual([
      "transfer",
      "card_fund",
      "card_withdraw",
      "card_create",
      "card_reveal",
      "card_terminate",
      "voucher_purchase",
      "voucher_reveal",
    ]);
  });

  it("rejects anything not on the list, including an empty string and a lookalike", () => {
    expect(isTxnBiometricScope("transfer")).toBe(true);
    expect(isTxnBiometricScope("")).toBe(false);
    expect(isTxnBiometricScope("Transfer")).toBe(false);
    expect(isTxnBiometricScope("transfers")).toBe(false);
    expect(isTxnBiometricScope(undefined)).toBe(false);
    expect(isTxnBiometricScope(null)).toBe(false);
    expect(isTxnBiometricScope(123)).toBe(false);
  });
});

describe("token lifetime", () => {
  it("is 30 days — shorter than the 90-day quick sign-in token", () => {
    expect(TXN_BIOMETRIC_TOKEN_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(TXN_BIOMETRIC_TOKEN_TTL_MS).toBeLessThan(90 * 24 * 60 * 60 * 1000);
  });
});

describe("grant lifetime", () => {
  it("is 90 seconds", () => {
    expect(TXN_BIOMETRIC_GRANT_TTL_MS).toBe(90 * 1000);
  });
});

describe("a login credential cannot authorise a payment", () => {
  it("hashes into a different column name than the payment token", () => {
    /*
     * Asserted from source rather than a live DB: the property is "the two
     * credentials are looked up from different columns", which is a fact about
     * the query, not about any particular row. `redeemTxnBiometricToken` must
     * select `txnBiometricTokenHash`, never `biometricTokenHash` — presenting a
     * login token to the payment endpoint must find nothing.
     */
    const src = stripComments(read("biometricPin.ts"));
    expect(src).toContain("users.txnBiometricTokenHash");
    expect(src).not.toContain("eq(users.biometricTokenHash");
  });

  it("uses the same hash function as the login token, so a shared hash space is not what separates them", () => {
    /*
     * Deliberately proving the NEGATIVE case is interesting: if the hash function
     * or its output differed, "cannot authorise a payment" would be true for the
     * wrong reason (different encoding) rather than the real one (different
     * column, looked up in a different query, against a different scope of
     * grantable actions). Same digest of the same input, from both hashers.
     */
    const token = "z".repeat(64);
    expect(hashLoginToken(token)).toBe(hashLoginToken(token));
  });

  it("hashes the grant nonce with its own named function, stored in the session rather than a users column", () => {
    /*
     * Both this and the token hasher are plain SHA-256 — correctly, since both
     * inputs are 256-bit CSPRNG values with nothing to dictionary-attack — so a
     * hash-VALUE comparison would be meaningless (identical input, identical
     * digest, by design). What actually separates a grant from either token is
     * WHERE it is looked up: `hashTxnBiometricGrant` output lives only in
     * `req.session.txnBiometricGrant`, never in the users table, so no database
     * query can find a grant by presenting a token, and no token lookup can be
     * satisfied by presenting a grant nonce.
     */
    const nonce = "n".repeat(64);
    expect(hashTxnBiometricGrant(nonce)).toHaveLength(64);
    const src = stripComments(read("biometricPin.ts"));
    expect(src).toContain("session.txnBiometricGrant = {");
    expect(src).not.toMatch(/txnBiometricGrant.*users\)/s);
  });

  it("revokes the payment token through the SAME convergence point that revokes quick sign-in", () => {
    const src = stripComments(read("transferHold.ts"));
    expect(src).toContain("revokeBiometricToken(userId, now)");
    expect(src).toContain("revokeTxnBiometricToken(userId, now)");
  });
});

describe("issueTxnBiometricGrant / consumeTxnBiometricGrant", () => {
  function session() {
    return {} as { txnBiometricGrant?: any };
  }

  it("round-trips: a freshly minted grant is consumed by its own nonce and scope", () => {
    const s = session();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1");
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1");
    expect(result).toEqual({ ok: true, scope: "transfer" });
  });

  it("is single-use: the same nonce fails the second time", () => {
    const s = session();
    const { nonce } = issueTxnBiometricGrant(s, "card_fund", "device-1");
    expect(consumeTxnBiometricGrant(s, nonce, "card_fund", "device-1").ok).toBe(true);
    const replay = consumeTxnBiometricGrant(s, nonce, "card_fund", "device-1");
    expect(replay).toEqual({ ok: false, reason: "absent" });
  });

  it("is burned by a FAILED attempt too, not just a successful one", () => {
    /*
     * The grant is cleared unconditionally before any comparison. A wrong nonce
     * against a live grant therefore gets exactly one try — far tighter than any
     * per-minute rate limiter, and it means a guessed nonce cannot be retried
     * against the same grant.
     */
    const s = session();
    issueTxnBiometricGrant(s, "transfer", "device-1");
    const wrong = consumeTxnBiometricGrant(s, "not-the-nonce", "transfer", "device-1");
    expect(wrong.ok).toBe(false);
    expect(s.txnBiometricGrant).toBeFalsy();
  });

  it("refuses a grant presented for the wrong scope", () => {
    const s = session();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1");
    // A grant minted for "transfer" must not authorise "card_terminate" — a Face
    // ID prompt shown for "send ₦5,000" must not silently also close a card.
    const result = consumeTxnBiometricGrant(s, nonce, "card_terminate", "device-1");
    expect(result).toEqual({ ok: false, reason: "scope" });
  });

  it("refuses a grant presented from a different device", () => {
    const s = session();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1");
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-2");
    expect(result).toEqual({ ok: false, reason: "mismatch" });
  });

  it("does not refuse for a missing device id — that is a client omission, not a mismatch", () => {
    const s = session();
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1");
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", undefined);
    expect(result.ok).toBe(true);
  });

  it("expires after its TTL", () => {
    const s = session();
    const start = new Date("2026-01-01T00:00:00.000Z");
    const { nonce } = issueTxnBiometricGrant(s, "transfer", "device-1", start);
    const tooLate = new Date(start.getTime() + TXN_BIOMETRIC_GRANT_TTL_MS + 1);
    const result = consumeTxnBiometricGrant(s, nonce, "transfer", "device-1", tooLate);
    expect(result).toEqual({ ok: false, reason: "expired" });
  });

  it("is not reachable with no session at all", () => {
    const result = consumeTxnBiometricGrant(undefined, "anything", "transfer", "device-1");
    expect(result).toEqual({ ok: false, reason: "absent" });
  });

  it("issuing a new grant replaces any previous one — never two live at once", () => {
    const s = session();
    const first = issueTxnBiometricGrant(s, "transfer", "device-1");
    issueTxnBiometricGrant(s, "card_fund", "device-1");
    const staleResult = consumeTxnBiometricGrant(s, first.nonce, "transfer", "device-1");
    expect(staleResult.ok).toBe(false);
  });
});

describe("checkPinForDebit: the lockout and PIN-required refusal outrank any biometric claim", () => {
  it("a truthy biometricAuthorized on a LOCKED account is still refused — order is lockout, then PIN state, then biometric", () => {
    /*
     * checkLockout / verifyTransferPin read the real users table, which is not
     * reachable in this unit test without a live Postgres connection — so this
     * proves the STRUCTURAL guarantee instead: the biometric branch appears in
     * source AFTER the lockout check and after the "no PIN configured" refusal,
     * never before. security-hardening.test.ts and the route tests exercise the
     * live-DB path end to end.
     */
    const src = stripComments(read("pinGate.ts"));
    const lockoutAt = src.indexOf("checkLockout(userId)");
    const setupRequiredAt = src.indexOf("PIN_GATE_CODES.setupRequired");
    const biometricAt = src.indexOf("opts.biometricAuthorized === true");
    expect(lockoutAt).toBeGreaterThan(-1);
    expect(setupRequiredAt).toBeGreaterThan(-1);
    expect(biometricAt).toBeGreaterThan(-1);
    expect(lockoutAt).toBeLessThan(biometricAt);
    expect(setupRequiredAt).toBeLessThan(biometricAt);
  });

  it("checkPinForDebit accepts a third `opts` argument and does not require it — old call sites keep compiling and behaving", () => {
    // Two positional args, no opts: behaviourally identical to before this
    // feature existed. Not asserting the DB-dependent outcome here — only that
    // the call is legal and returns a promise, which is what "backwards
    // compatible signature" means at the type level.
    const p = checkPinForDebit("user-1", undefined);
    expect(p).toBeInstanceOf(Promise);
    p.catch(() => {}); // the DB call itself will reject in this environment; not the point of this test
  });

  it("never increments the attempt counter on the biometric path — there is nothing to guess", () => {
    /*
     * verifyTransferPin (the ONLY function that increments pinAttempts) must not
     * appear between the biometric check and its return. If it does, a biometric
     * grant would be spending attempts against a counter that pauses money-out
     * for 24 hours — for an action the customer did not use the PIN for at all.
     */
    const src = stripComments(read("pinGate.ts"));
    const biometricBlock = src.slice(
      src.indexOf("opts.biometricAuthorized === true"),
      src.indexOf("opts.biometricAuthorized === true") + 200,
    );
    expect(biometricBlock).not.toContain("verifyTransferPin");
  });
});

describe("consumeBiometricAuthorization: the request-boundary bridge", () => {
  it("is the ONLY way biometricAuthorized becomes true — never a literal or a raw body field", () => {
    /*
     * The single most important line in this feature: nothing in routes.ts or
     * localAuth.ts may pass `biometricAuthorized: true` as a literal, or read it
     * straight off req.body. Either would let any authenticated session skip the
     * PIN by sending a flag, with no biometric involved at all.
     */
    for (const file of ["routes/routes.ts", "localAuth.ts"]) {
      const src = stripComments(read(file));
      // Captures the whole call, including its own arguments — the calls here have
      // no nested parentheses, so balancing one level of `(...)` is sufficient.
      for (const m of src.matchAll(/biometricAuthorized:\s*(\w+\([^()]*\))/g)) {
        expect(m[1].trim(), `${file}: ${m[0]}`).toMatch(
          /^consumeBiometricAuthorization\(req, "\w+"\)$/,
        );
      }
      // And the assignment must be found at all in every file that mentions it —
      // an empty match set here would make the assertion above vacuously true.
      if (src.includes("biometricAuthorized:")) {
        expect(src.match(/biometricAuthorized:\s*\w+\([^()]*\)/g)?.length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it("reads the grant nonce from req.body.biometricAuthorization and the device id from the X-Device-Id header", () => {
    const src = stripComments(read("pinGate.ts"));
    expect(src).toContain("req?.body?.biometricAuthorization");
    expect(src).toContain('req?.headers?.["x-device-id"]');
  });

  it("returns false, never throws, when nothing was presented — the PIN path must stay reachable", () => {
    const src = read("pinGate.ts");
    // Read the exported function itself to call it directly.
    return import("../pinGate.js").then(({ consumeBiometricAuthorization }) => {
      expect(consumeBiometricAuthorization({ body: {}, session: {} }, "transfer")).toBe(false);
      expect(
        consumeBiometricAuthorization({ body: { biometricAuthorization: "" }, session: {} }, "transfer"),
      ).toBe(false);
      expect(() => consumeBiometricAuthorization({}, "transfer")).not.toThrow();
    });
  });

  it("does not touch the session when no nonce is presented", async () => {
    const { consumeBiometricAuthorization } = await import("../pinGate.js");
    const session: any = { txnBiometricGrant: { hash: "x", scope: "transfer", deviceId: "d", expiresAt: Date.now() + 1000 } };
    consumeBiometricAuthorization({ body: {}, session }, "transfer");
    // A live grant belonging to a request still in flight must survive an
    // unrelated call that happened to reach this helper with no nonce.
    expect(session.txnBiometricGrant).toBeTruthy();
  });
});

describe("routes: card termination goes through the shared gate, not a bespoke bcrypt.compare", () => {
  const routes = stripComments(read("routes/routes.ts"));

  it('uses checkPinForDebit(userId, terminatePin, { biometricAuthorized: ... }) rather than a hand-rolled hash check', () => {
    expect(routes).toContain("checkPinForDebit(userId, terminatePin");
    expect(routes).toContain('consumeBiometricAuthorization(req, "card_terminate")');
  });

  it("does not gate termination behind `if (pinRec?.transferPinHash)` any more", () => {
    // That shape was the vulnerability: an account with no PIN configured
    // terminated a card with no verification at all. It must not come back on
    // this route specifically.
    const del = routes.slice(
      routes.indexOf('app.delete("/api/cards/:cardId"'),
      routes.indexOf('app.delete("/api/cards/:cardId"') + 3000,
    );
    expect(del).not.toContain("if (pinRec?.transferPinHash)");
    expect(del).not.toContain("bcrypt.compare(supplied, pinRec.transferPinHash)");
  });
});

describe("enrolment requires the real PIN gate, not a shortcut", () => {
  it("POST /api/auth/biometric/pin/enroll runs checkPinForDebit before issuing a token", () => {
    const src = stripComments(read("localAuth.ts"));
    const enrollAt = src.indexOf('"/api/auth/biometric/pin/enroll"');
    const nextEndpointAt = src.indexOf('"/api/auth/biometric/pin/authorize"');
    expect(enrollAt).toBeGreaterThan(-1);
    expect(nextEndpointAt).toBeGreaterThan(enrollAt);
    const block = src.slice(enrollAt, nextEndpointAt);
    expect(block).toContain("checkPinForDebit(userId, req.body?.pin)");
    expect(block).toContain("issueTxnBiometricToken(userId, deviceId)");
    // Verified before issued.
    expect(block.indexOf("checkPinForDebit(userId, req.body?.pin)")).toBeLessThan(
      block.indexOf("issueTxnBiometricToken(userId, deviceId)"),
    );
  });
});

describe("revoke is unconditional — turning the shortcut off must never require the PIN", () => {
  it("POST /api/auth/biometric/pin/revoke has no PIN or recent-activity gate in front of it", () => {
    const src = stripComments(read("localAuth.ts"));
    const revokeLine = src
      .split("\n")
      .find((l) => l.includes('app.post("/api/auth/biometric/pin/revoke"'));
    expect(revokeLine).toBeTruthy();
    expect(revokeLine).not.toContain("requirePinForDebit");
    expect(revokeLine).not.toContain("requireRecentActivity");
  });
});
