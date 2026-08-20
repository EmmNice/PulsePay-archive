import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ADMIN_CHALLENGE_TTL_MS,
  ADMIN_RP_ID,
  adminSecondFactorPolicy,
  createAdminWebauthnService,
  sanitiseDeviceLabel,
  type AdminCredentialRecord,
  type AdminWebauthnStore,
} from "../adminWebauthn";

/**
 * What can and cannot be tested here.
 *
 * A genuine WebAuthn ceremony needs an authenticator's private key, which this suite has
 * no way to produce — so the tests that would "prove" a successful assertion are the ones
 * a real security key must prove, and pretending otherwise with a stubbed verifier would
 * assert only that the stub was called.
 *
 * What IS tested is everything around the signature, which is where the exploitable
 * mistakes live: the challenge being single-use, a revoked key being genuinely dead, a
 * credential belonging to a different admin being refused, the counter-regression check,
 * and the policy that stops OTP being a parallel way in.
 */

const NOW = new Date("2026-08-18T12:00:00.000Z");

function fakeStore(seed: AdminCredentialRecord[] = []) {
  let credentials = [...seed];
  const challenges: { userId: string; purpose: string; challenge: string; expiresAt: Date; consumedAt: Date | null }[] = [];
  let nextId = credentials.length + 1;

  const store: AdminWebauthnStore & { credentials: () => AdminCredentialRecord[]; challenges: () => typeof challenges } = {
    credentials: () => credentials,
    challenges: () => challenges,
    async listCredentials(userId) {
      return credentials.filter((c) => c.userId === userId);
    },
    async findCredential(userId, credentialId) {
      return credentials.find((c) => c.userId === userId && c.credentialId === credentialId) ?? null;
    },
    async insertCredential(input) {
      const id = nextId++;
      credentials.push({ id, lastUsedAt: null, ...input } as AdminCredentialRecord);
      return id;
    },
    async touchCredential(id, counter, when) {
      credentials = credentials.map((c) => (c.id === id ? { ...c, counter, lastUsedAt: when } : c));
    },
    async revokeCredential(userId, id) {
      const before = credentials.length;
      credentials = credentials.filter((c) => !(c.id === id && c.userId === userId));
      return credentials.length < before;
    },
    async saveChallenge(input) {
      // Mirrors the real store: an earlier live challenge for the same purpose is spent.
      for (const c of challenges) {
        if (c.userId === input.userId && c.purpose === input.purpose && !c.consumedAt) c.consumedAt = NOW;
      }
      challenges.push({ ...input, consumedAt: null });
    },
    async takeChallenge(userId, purpose, when) {
      const found = challenges.find(
        (c) => c.userId === userId && c.purpose === purpose && !c.consumedAt && c.expiresAt.getTime() > when.getTime(),
      );
      if (!found) return null;
      found.consumedAt = when;
      return found.challenge;
    },
  };
  return store;
}

function credential(over: Partial<AdminCredentialRecord> = {}): AdminCredentialRecord {
  return {
    id: 1,
    userId: "admin-1",
    credentialId: "cred-aaa",
    publicKey: Buffer.from("not-a-real-key").toString("base64url"),
    counter: 4,
    deviceLabel: "YubiKey 5C",
    createdAt: NOW,
    lastUsedAt: null,
    ...over,
  };
}

const service = (store: AdminWebauthnStore) => createAdminWebauthnService({ store, now: () => NOW });

describe("which factor an administrator must use", () => {
  it("a passkey holder is passkey-only, enforcement or not", () => {
    /*
     * The core of "no SMS OTP as primary". If both remain available, the attacker with a
     * stolen password chooses, and the hardware key protects nobody.
     */
    expect(adminSecondFactorPolicy({ hasPasskey: true, enforcementOn: false })).toBe("passkey");
    expect(adminSecondFactorPolicy({ hasPasskey: true, enforcementOn: true })).toBe("passkey");
  });

  it("no passkey and enforcement on means enrol first, NOT fall back to OTP", () => {
    // A silent fallback would make the enforcement setting decorative.
    expect(adminSecondFactorPolicy({ hasPasskey: false, enforcementOn: true })).toBe("enrolment_required");
  });

  it("no passkey and enforcement off still allows OTP, so nobody is locked out by the deploy", () => {
    expect(adminSecondFactorPolicy({ hasPasskey: false, enforcementOn: false })).toBe("otp");
  });
});

describe("the relying party is the admin host", () => {
  it("is configurable, because a passkey is bound to one domain", () => {
    // A credential registered against the customer host cannot verify here, and the
    // failure is silent — hence its own environment variable.
    const source = readFileSync(join(__dirname, "../adminWebauthn.ts"), "utf8");
    expect(source).toContain("process.env.ADMIN_WEBAUTHN_RP_ID");
    expect(source).toContain("process.env.ADMIN_WEBAUTHN_ORIGIN");
    expect(ADMIN_RP_ID).toBeTruthy();
  });

  it("demands user verification, unlike the customer flow", () => {
    const source = readFileSync(join(__dirname, "../adminWebauthn.ts"), "utf8");
    // "preferred" would let a plugged-in key alone be sufficient.
    expect(source).toContain('userVerification: "required"');
    expect(source).toContain("requireUserVerification: true");
    expect(source).not.toContain('userVerification: "preferred"');
  });
});

describe("challenges", () => {
  it("are stored, so they survive a restart and another replica", async () => {
    const store = fakeStore([credential()]);
    await service(store).beginAuthentication("admin-1");
    expect(store.challenges()).toHaveLength(1);
    expect(store.challenges()[0].expiresAt.getTime()).toBe(NOW.getTime() + ADMIN_CHALLENGE_TTL_MS);
  });

  it("are single-use: a second verification with the same one has nothing to consume", async () => {
    const store = fakeStore([credential()]);
    const svc = service(store);
    await svc.beginAuthentication("admin-1");
    // First attempt consumes it — it fails on the signature, which is expected here.
    const first = await svc.completeAuthentication("admin-1", { id: "cred-aaa" } as any);
    expect(first.ok).toBe(false);
    const second = await svc.completeAuthentication("admin-1", { id: "cred-aaa" } as any);
    expect(second).toEqual({ ok: false, reason: "no_challenge" });
  });

  it("a new one invalidates the previous, so a captured challenge does not stay live", async () => {
    const store = fakeStore([credential()]);
    const svc = service(store);
    await svc.beginAuthentication("admin-1");
    await svc.beginAuthentication("admin-1");
    const live = store.challenges().filter((c) => !c.consumedAt);
    expect(live).toHaveLength(1);
  });

  it("registration and authentication challenges do not substitute for each other", async () => {
    const store = fakeStore([credential()]);
    const svc = service(store);
    await svc.beginRegistration("admin-1", "admin@example.com");
    // Only a register-purpose challenge exists, so authentication has none.
    const result = await svc.completeAuthentication("admin-1", { id: "cred-aaa" } as any);
    expect(result).toEqual({ ok: false, reason: "no_challenge" });
  });

  it("an expired challenge is not spendable", async () => {
    const store = fakeStore([credential()]);
    await service(store).beginAuthentication("admin-1");
    const late = createAdminWebauthnService({
      store,
      now: () => new Date(NOW.getTime() + ADMIN_CHALLENGE_TTL_MS + 1),
    });
    expect(await late.completeAuthentication("admin-1", { id: "cred-aaa" } as any))
      .toEqual({ ok: false, reason: "no_challenge" });
  });
});

describe("authentication refusals", () => {
  it("refuses when the account has no credentials at all", async () => {
    const store = fakeStore([]);
    const svc = service(store);
    // No credentials means beginAuthentication returns null, so seed a challenge via a
    // registration ceremony to reach the credential check.
    await store.saveChallenge({ userId: "admin-1", purpose: "authenticate", challenge: "c", expiresAt: new Date(NOW.getTime() + 1000) });
    expect(await svc.completeAuthentication("admin-1", { id: "cred-aaa" } as any))
      .toEqual({ ok: false, reason: "no_credentials" });
  });

  it("refuses a credential that belongs to a different administrator", async () => {
    const store = fakeStore([credential({ userId: "admin-2", credentialId: "cred-other" }), credential()]);
    const svc = service(store);
    await svc.beginAuthentication("admin-1");
    expect(await svc.completeAuthentication("admin-1", { id: "cred-other" } as any))
      .toEqual({ ok: false, reason: "unknown_credential" });
  });

  it("offers no options at all when nothing is enrolled", async () => {
    expect(await service(fakeStore([])).beginAuthentication("admin-1")).toBeNull();
  });

  it("names every enrolled credential in the options, so any registered device works", async () => {
    const store = fakeStore([credential(), credential({ id: 2, credentialId: "cred-bbb" })]);
    const options = await service(store).beginAuthentication("admin-1");
    expect(options?.allowCredentials?.map((c: any) => c.id).sort()).toEqual(["cred-aaa", "cred-bbb"]);
  });

  it("checks for a regressed counter, the cloned-authenticator signal", () => {
    const source = readFileSync(join(__dirname, "../adminWebauthn.ts"), "utf8");
    expect(source).toContain("counter_regressed");
    // Equality at zero is legitimate for some platform passkeys, so only a regression is
    // refused — guarding on `>= 0` would break real hardware.
    expect(source).toContain("match.counter > 0 && newCounter <= match.counter");
  });
});

describe("multiple credentials, and revocation", () => {
  it("keeps both keys when a second is enrolled", async () => {
    // The customer flow overwrites; for an admin that would destroy the security key the
    // moment a laptop passkey was added.
    const store = fakeStore([credential()]);
    await store.insertCredential({
      userId: "admin-1", credentialId: "cred-bbb", publicKey: "k", counter: 0, deviceLabel: "MacBook", createdAt: NOW,
    });
    expect(await service(store).listCredentials("admin-1")).toHaveLength(2);
  });

  it("excludes already-registered keys from a new registration", async () => {
    const store = fakeStore([credential()]);
    const options = await service(store).beginRegistration("admin-1", "admin@example.com");
    expect(options.excludeCredentials?.map((c: any) => c.id)).toEqual(["cred-aaa"]);
  });

  it("a revoked credential stops being offered and stops verifying", async () => {
    const store = fakeStore([credential(), credential({ id: 2, credentialId: "cred-bbb" })]);
    const svc = service(store);
    const result = await svc.revokeCredential("admin-1", 1);
    expect(result).toEqual({ ok: true, remaining: 1 });
    const options = await svc.beginAuthentication("admin-1");
    expect(options?.allowCredentials?.map((c: any) => c.id)).toEqual(["cred-bbb"]);
    expect(await svc.completeAuthentication("admin-1", { id: "cred-aaa" } as any))
      .toEqual({ ok: false, reason: "unknown_credential" });
  });

  it("will not let one administrator revoke another's key", async () => {
    const store = fakeStore([credential({ userId: "admin-2" })]);
    expect(await service(store).revokeCredential("admin-1", 1)).toEqual({ ok: false, remaining: 0 });
  });

  it("never returns the public key or counter to the console", async () => {
    const listed = await service(fakeStore([credential()])).listCredentials("admin-1");
    expect(listed[0]).toEqual({ id: 1, deviceLabel: "YubiKey 5C", createdAt: NOW, lastUsedAt: null });
  });

  it("reports hasPasskey from live credentials only", async () => {
    const store = fakeStore([credential()]);
    const svc = service(store);
    expect(await svc.hasPasskey("admin-1")).toBe(true);
    await svc.revokeCredential("admin-1", 1);
    expect(await svc.hasPasskey("admin-1")).toBe(false);
  });
});

describe("device labels", () => {
  it("trims and caps a label", () => {
    expect(sanitiseDeviceLabel("  YubiKey 5C  ")).toBe("YubiKey 5C");
    expect(sanitiseDeviceLabel("x".repeat(200))?.length).toBe(60);
  });

  it("strips control characters and rejects the empty case", () => {
    expect(sanitiseDeviceLabel("Yubi\u0000Key")).toBe("YubiKey");
    expect(sanitiseDeviceLabel("   ")).toBeNull();
    expect(sanitiseDeviceLabel(42)).toBeNull();
  });
});

describe("the routes", () => {
  const routes = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
  const migration = readFileSync(join(__dirname, "../migrate_security.ts"), "utf8");
  const controls = readFileSync(join(__dirname, "../controls.ts"), "utf8");

  const line = (needle: string) => {
    const at = routes.indexOf(needle);
    expect(at, `${needle} not found`).toBeGreaterThan(-1);
    return routes.slice(at, routes.indexOf("\n", at));
  };

  it("gates enrolment behind a complete admin session", () => {
    expect(line('app.post("/api/admin/webauthn/register/options"')).toContain("isAdminMiddleware");
    expect(line('app.post("/api/admin/webauthn/register/verify"')).toContain("isAdminMiddleware");
    expect(line('app.delete("/api/admin/webauthn/credentials/:id"')).toContain("isAdminMiddleware");
  });

  it("does NOT gate login behind the admin session, which it is there to create", () => {
    const options = line('app.post("/api/admin/webauthn/login/options"');
    const verify = line('app.post("/api/admin/webauthn/login/verify"');
    expect(options).not.toContain("isAdminMiddleware");
    expect(verify).not.toContain("isAdminMiddleware");
    // But the password step must already be proven, and both are rate limited.
    expect(options).toContain("adminOtpLimiter");
    expect(verify).toContain("adminOtpLimiter");
  });

  it("resolves the login subject from proven identity, never from the body", () => {
    const at = routes.indexOf('app.post("/api/admin/webauthn/login/verify"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain("resolveAdminOtpSubject(req)");
    expect(body).not.toMatch(/req\.body\??\.userId/);
  });

  it("mints the same admin session cookie the OTP path does", () => {
    const at = routes.indexOf('app.post("/api/admin/webauthn/login/verify"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    // Two different records of "2FA complete" is how the weaker one ends up counting.
    expect(body).toContain("setAdminSessionCookie(res, req, userId)");
    expect(body).toContain("issueAdminToken(userId)");
  });

  it("refuses OTP for an administrator who holds a passkey — in BOTH otp routes", () => {
    // send and verify. Guarding only one leaves the other as the way in.
    expect(routes.match(/const factor = await secondFactorFor\(userId\);/g) ?? []).toHaveLength(2);
    expect(routes.match(/ADMIN_WEBAUTHN_REQUIRED/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("records a failed assertion and counts it toward the IP block", () => {
    const at = routes.indexOf('app.post("/api/admin/webauthn/login/verify"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain('logSecurityEvent("admin_webauthn_auth_fail"');
    expect(body).toContain("recordAdminFailedAttempt(");
  });

  it("refuses to remove the last passkey while enforcement is on", () => {
    const at = routes.indexOf('app.delete("/api/admin/webauthn/credentials/:id"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain("WEBAUTHN_LAST_CREDENTIAL");
    expect(body).toContain("existing.length <= 1");
  });

  it("creates both tables in a migration", () => {
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS admin_webauthn_credentials");
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS admin_webauthn_challenges");
    // The UNIQUE is load-bearing: a duplicate row's stale counter would make every later
    // assertion look like a clone.
    expect(migration).toContain("credential_id text NOT NULL UNIQUE");
  });

  it("has an enforcement control that defaults to off", () => {
    expect(controls).toContain("admin_webauthn_required: boolean;");
    expect(controls).toContain("admin_webauthn_required: false,");
  });

  it("consumes the stored challenge with a conditional UPDATE", () => {
    const at = routes.indexOf("async takeChallenge(");
    const body = routes.slice(at, routes.indexOf("\n      },", at));
    // Read-then-write would let two concurrent verifications share one challenge.
    expect(body).toContain("isNull(adminWebauthnChallenges.consumedAt)");
    expect(body).toContain("gt(adminWebauthnChallenges.expiresAt, when)");
  });

  it("reads and revokes credentials with revokedAt IS NULL everywhere", () => {
    const at = routes.indexOf("const adminWebauthn = createAdminWebauthnService({");
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    // A soft delete honoured in only some queries is not a revocation.
    const reads = body.match(/isNull\(adminWebauthnCredentials\.revokedAt\)/g) ?? [];
    expect(reads.length).toBeGreaterThanOrEqual(3);
  });
});
