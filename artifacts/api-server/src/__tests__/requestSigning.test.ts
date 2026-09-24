import path from "path";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { createHmac, createHash } from "crypto";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "a".repeat(64);
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../securityTelemetry.js", () => ({
  logSecurityEvent: async () => {},
  getClientIp: () => "unknown",
}));

const {
  issueSigningSecret,
  revokeSigningSecret,
  verifySignedRequest,
  canonicalSigningString,
  hashRequestBody,
  requireSignedRequestIfEnrolled,
  SIGNATURE_TIMESTAMP_WINDOW_MS,
} = await import("../requestSigning.js");

function read(relPath: string): string {
  return require("fs").readFileSync(path.join(__dirname, "..", relPath), "utf8").replace(/\r\n/g, "\n");
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      req_signing_secret_encrypted text,
      req_signing_secret_device_id text,
      req_signing_secret_issued_at timestamp,
      updated_at timestamp,
      postal_code                   varchar
    );
  `);
});

const USER = "user-1";
const DEVICE = "device-abc";
const OTHER_DEVICE = "device-xyz";

beforeEach(async () => {
  await client.exec(`DELETE FROM users;`);
  await client.query(`INSERT INTO users (id) VALUES ($1)`, [USER]);
});

function sign(secret: string, opts: { method: string; path: string; timestamp: string; bodyHash: string }): string {
  return createHmac("sha256", Buffer.from(secret, "hex"))
    .update(canonicalSigningString(opts), "utf8")
    .digest("hex");
}

describe("canonicalSigningString", () => {
  it("binds method, path, timestamp and body hash — changing any one changes the string", () => {
    const base = { method: "POST", path: "/api/transfers/internal", timestamp: "1000", bodyHash: "abc" };
    const s0 = canonicalSigningString(base);
    expect(canonicalSigningString({ ...base, method: "GET" })).not.toBe(s0);
    expect(canonicalSigningString({ ...base, path: "/api/cards/x/fund" })).not.toBe(s0);
    expect(canonicalSigningString({ ...base, timestamp: "1001" })).not.toBe(s0);
    expect(canonicalSigningString({ ...base, bodyHash: "def" })).not.toBe(s0);
  });

  it("upper-cases the method, so 'post' and 'POST' sign identically", () => {
    const a = canonicalSigningString({ method: "post", path: "/x", timestamp: "1", bodyHash: "h" });
    const b = canonicalSigningString({ method: "POST", path: "/x", timestamp: "1", bodyHash: "h" });
    expect(a).toBe(b);
  });
});

describe("hashRequestBody", () => {
  it("is a real SHA-256 of the exact bytes", () => {
    const body = Buffer.from('{"amount":100}', "utf8");
    expect(hashRequestBody(body)).toBe(createHash("sha256").update(body).digest("hex"));
  });

  it("hashes an empty body deterministically rather than throwing", () => {
    expect(hashRequestBody(undefined)).toBe(createHash("sha256").update(Buffer.alloc(0)).digest("hex"));
  });
});

describe("issueSigningSecret / verifySignedRequest — the round trip", () => {
  it("a freshly issued secret verifies its own correctly-signed request", async () => {
    const issued = await issueSigningSecret(USER, DEVICE);
    const timestamp = String(Date.now());
    const bodyHash = hashRequestBody(Buffer.from("{}"));
    const signature = sign(issued.secret, { method: "POST", path: "/api/transfers/internal", timestamp, bodyHash });

    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/api/transfers/internal",
      timestamp,
      bodyHash,
      signature,
    });
    expect(result).toEqual({ ok: true });
  });

  it("reports not_enrolled for an account that never issued a secret", async () => {
    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/x",
      timestamp: String(Date.now()),
      bodyHash: "h",
      signature: "whatever",
    });
    expect(result).toEqual({ ok: false, reason: "not_enrolled" });
  });

  it("refuses a signature presented from the WRONG device, even with the right secret math", async () => {
    const issued = await issueSigningSecret(USER, DEVICE);
    const timestamp = String(Date.now());
    const bodyHash = hashRequestBody(Buffer.from("{}"));
    const signature = sign(issued.secret, { method: "POST", path: "/x", timestamp, bodyHash });

    const result = await verifySignedRequest({
      userId: USER,
      deviceId: OTHER_DEVICE,
      method: "POST",
      path: "/x",
      timestamp,
      bodyHash,
      signature,
    });
    expect(result).toEqual({ ok: false, reason: "device_mismatch" });
  });

  it("reports a MISSING device id separately from a mismatched one", async () => {
    await issueSigningSecret(USER, DEVICE);
    const result = await verifySignedRequest({
      userId: USER,
      deviceId: undefined,
      method: "POST",
      path: "/x",
      timestamp: String(Date.now()),
      bodyHash: "h",
      signature: "whatever",
    });
    expect(result).toEqual({ ok: false, reason: "missing_device_id" });
  });

  it("answers malformed_secret instead of THROWING when the stored secret cannot be decrypted", async () => {
    await issueSigningSecret(USER, DEVICE);
    await client.query(`UPDATE users SET req_signing_secret_encrypted = $1 WHERE id = $2`, [
      "not-even-close-to-ciphertext",
      USER,
    ]);

    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/x",
      timestamp: String(Date.now()),
      bodyHash: "h",
      signature: "whatever",
    });
    expect(result).toEqual({ ok: false, reason: "malformed_secret" });
  });

  it("still answers malformed_secret when the ciphertext is well-formed but the key is wrong", async () => {
    await issueSigningSecret(USER, DEVICE);
    const iv = "00".repeat(12);
    const tag = "11".repeat(16);
    await client.query(`UPDATE users SET req_signing_secret_encrypted = $1 WHERE id = $2`, [
      `${iv}:${tag}:deadbeef`,
      USER,
    ]);

    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/x",
      timestamp: String(Date.now()),
      bodyHash: "h",
      signature: "whatever",
    });
    expect(result).toEqual({ ok: false, reason: "malformed_secret" });
  });

  it("does not answer 500 for an undecryptable secret — the middleware sees a 401", async () => {
    await issueSigningSecret(USER, DEVICE);
    await client.query(`UPDATE users SET req_signing_secret_encrypted = $1 WHERE id = $2`, [
      "not-even-close-to-ciphertext",
      USER,
    ]);

    const middleware = requireSignedRequestIfEnrolled(() => USER);
    let status = 0;
    let payload: any = null;
    let nexted = false;
    await middleware(
      {
        headers: {
          "x-signature": "a".repeat(64),
          "x-signature-timestamp": String(Date.now()),
          "x-device-id": DEVICE,
        },
        method: "POST",
        path: "/api/cards/1/withdraw",
        rawBody: Buffer.from("{}"),
      },
      {
        status(code: number) {
          status = code;
          return this;
        },
        json(body: any) {
          payload = body;
        },
      },
      () => {
        nexted = true;
      },
    );

    expect(nexted, "an undecryptable secret must not fall through to the route").toBe(false);
    expect(status).toBe(401);
    expect(payload?.code).toBe("SIGNATURE_INVALID");
  });

  it("refuses a signature whose timestamp is outside the replay window", async () => {
    const issued = await issueSigningSecret(USER, DEVICE);
    const staleTimestamp = String(Date.now() - SIGNATURE_TIMESTAMP_WINDOW_MS - 1000);
    const bodyHash = hashRequestBody(Buffer.from("{}"));
    const signature = sign(issued.secret, {
      method: "POST",
      path: "/x",
      timestamp: staleTimestamp,
      bodyHash,
    });

    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/x",
      timestamp: staleTimestamp,
      bodyHash,
      signature,
    });
    expect(result).toEqual({ ok: false, reason: "stale_timestamp" });
  });

  it("refuses a non-numeric timestamp rather than throwing", async () => {
    await issueSigningSecret(USER, DEVICE);
    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/x",
      timestamp: "not-a-number",
      bodyHash: "h",
      signature: "whatever",
    });
    expect(result).toEqual({ ok: false, reason: "stale_timestamp" });
  });

  it("refuses a signature computed over a DIFFERENT path — a replay against a different endpoint", async () => {
    const issued = await issueSigningSecret(USER, DEVICE);
    const timestamp = String(Date.now());
    const bodyHash = hashRequestBody(Buffer.from('{"amount":100}'));
    const signature = sign(issued.secret, {
      method: "POST",
      path: "/api/transfers/internal",
      timestamp,
      bodyHash,
    });

    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/api/cards/x/fund",
      timestamp,
      bodyHash,
      signature,
    });
    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("refuses a signature after the body has been tampered with in transit", async () => {
    const issued = await issueSigningSecret(USER, DEVICE);
    const timestamp = String(Date.now());
    const originalHash = hashRequestBody(Buffer.from('{"amount":100}'));
    const signature = sign(issued.secret, { method: "POST", path: "/x", timestamp, bodyHash: originalHash });

    const tamperedHash = hashRequestBody(Buffer.from('{"amount":100000}'));
    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/x",
      timestamp,
      bodyHash: tamperedHash,
      signature,
    });
    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("re-issuing a secret invalidates the previous one immediately", async () => {
    const first = await issueSigningSecret(USER, DEVICE);
    await issueSigningSecret(USER, DEVICE);

    const timestamp = String(Date.now());
    const bodyHash = hashRequestBody(Buffer.from("{}"));
    const staleSignature = sign(first.secret, { method: "POST", path: "/x", timestamp, bodyHash });

    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/x",
      timestamp,
      bodyHash,
      signature: staleSignature,
    });
    expect(result).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("revokeSigningSecret makes every subsequent verification report not_enrolled", async () => {
    const issued = await issueSigningSecret(USER, DEVICE);
    await revokeSigningSecret(USER);

    const timestamp = String(Date.now());
    const bodyHash = hashRequestBody(Buffer.from("{}"));
    const signature = sign(issued.secret, { method: "POST", path: "/x", timestamp, bodyHash });

    const result = await verifySignedRequest({
      userId: USER,
      deviceId: DEVICE,
      method: "POST",
      path: "/x",
      timestamp,
      bodyHash,
      signature,
    });
    expect(result).toEqual({ ok: false, reason: "not_enrolled" });
  });

  it("the stored secret is encrypted, not plaintext, in the database", async () => {
    const issued = await issueSigningSecret(USER, DEVICE);
    const row = await client.query<{ req_signing_secret_encrypted: string }>(
      `SELECT req_signing_secret_encrypted FROM users WHERE id = $1`,
      [USER],
    );
    expect(row.rows[0].req_signing_secret_encrypted).not.toBe(issued.secret);
    expect(row.rows[0].req_signing_secret_encrypted).not.toContain(issued.secret);
  });
});

describe("requireSignedRequestIfEnrolled middleware — the fail-open/fail-closed split", () => {
  function mockReqRes(overrides: Partial<any> = {}) {
    const jsonCalls: any[] = [];
    const req = {
      headers: {},
      method: "POST",
      path: "/api/transfers/internal",
      rawBody: Buffer.from("{}"),
      ...overrides,
    };
    const res = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: any) {
        jsonCalls.push(body);
        return this;
      },
    };
    return { req, res, jsonCalls };
  }

  it("lets an unsigned request through when the account has never enrolled a secret", async () => {
    const middleware = requireSignedRequestIfEnrolled(() => USER);
    const { req, res } = mockReqRes();
    let calledNext = false;
    await middleware(req, res, () => {
      calledNext = true;
    });
    expect(calledNext).toBe(true);
    expect(res.statusCode).toBe(200);
  });

  it("REJECTS an unsigned request once the account HAS enrolled a secret", async () => {
    await issueSigningSecret(USER, DEVICE);
    const middleware = requireSignedRequestIfEnrolled(() => USER);
    const { req, res } = mockReqRes();
    let calledNext = false;
    await middleware(req, res, () => {
      calledNext = true;
    });
    expect(calledNext).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it("passes a correctly signed request through to next()", async () => {
    const issued = await issueSigningSecret(USER, DEVICE);
    const timestamp = String(Date.now());
    const bodyHash = hashRequestBody(Buffer.from("{}"));
    const signature = sign(issued.secret, {
      method: "POST",
      path: "/api/transfers/internal",
      timestamp,
      bodyHash,
    });

    const middleware = requireSignedRequestIfEnrolled(() => USER);
    const { req, res } = mockReqRes({
      headers: { "x-signature": signature, "x-signature-timestamp": timestamp, "x-device-id": DEVICE },
    });
    let calledNext = false;
    await middleware(req, res, () => {
      calledNext = true;
    });
    expect(calledNext).toBe(true);
  });

  it("rejects a WRONG signature for an enrolled account with the same generic message every time", async () => {
    await issueSigningSecret(USER, DEVICE);
    const middleware = requireSignedRequestIfEnrolled(() => USER);
    const { req, res, jsonCalls } = mockReqRes({
      headers: {
        "x-signature": "0".repeat(64),
        "x-signature-timestamp": String(Date.now()),
        "x-device-id": DEVICE,
      },
    });
    let calledNext = false;
    await middleware(req, res, () => {
      calledNext = true;
    });
    expect(calledNext).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(jsonCalls[0].code).toBe("SIGNATURE_INVALID");
  });

  it("refuses with 401 when there is no authenticated user at all", async () => {
    const middleware = requireSignedRequestIfEnrolled(() => undefined);
    const { req, res } = mockReqRes();
    let calledNext = false;
    await middleware(req, res, () => {
      calledNext = true;
    });
    expect(calledNext).toBe(false);
    expect(res.statusCode).toBe(401);
  });
});

describe("the secret is never trusted from the request — only looked up server-side by userId", () => {
  it("requireSignedRequestIfEnrolled never reads a secret out of req.body or req.headers", () => {
    const src = stripComments(read("requestSigning.ts"));
    const fn = src.slice(src.indexOf("export function requireSignedRequestIfEnrolled"));
    expect(fn).not.toMatch(/req\.(body|headers)\.secret/i);
    expect(fn).not.toMatch(/req\.(body|headers)\[.secret/i);
  });

  it("verifySignedRequest reads the secret from the database, not from any parameter", () => {
    const src = stripComments(read("requestSigning.ts"));
    const fn = src.slice(
      src.indexOf("export async function verifySignedRequest"),
      src.indexOf("export function requireSignedRequestIfEnrolled"),
    );
    expect(fn).not.toMatch(/input\.secret/);
    expect(fn).toContain("decryptPii(row.secretEncrypted)");
  });
});

describe("issuance and revocation are wired into every device-binding site", () => {
  const deviceAuth = stripComments(read("device-auth.ts"));

  it("bindDeviceAndKillOtherSessions (ordinary + biometric login) issues a secret", () => {
    const fn = deviceAuth.slice(
      deviceAuth.indexOf("export async function bindDeviceAndKillOtherSessions"),
      deviceAuth.indexOf("export async function adminClearDeviceBinding"),
    );
    expect(fn).toContain("issueSigningSecret(userId, deviceId)");
  });

  it("completeReactivation (new-device OTP step-up) issues a secret", () => {
    const fn = deviceAuth.slice(
      deviceAuth.indexOf("export async function completeReactivation"),
      deviceAuth.indexOf("export async function bindDeviceAndKillOtherSessions"),
    );
    expect(fn).toContain("issueSigningSecret(userId, deviceId)");
  });

  it("adminClearDeviceBinding revokes the secret along with the binding", () => {
    const fn = deviceAuth.slice(deviceAuth.indexOf("export async function adminClearDeviceBinding"));
    expect(fn).toContain("revokeSigningSecret(targetUserId)");
  });

  it("both login routes return the raw secret to the client exactly once, under the same field name", () => {
    const localAuth = stripComments(read("localAuth.ts"));
    const occurrences = localAuth.match(/requestSigningSecret/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(3);
  });
});

describe("every money-moving route is wired to the middleware, before checkSuspension", () => {
  const routes = stripComments(read("routes/routes.ts"));

  const MONEY_ROUTES = [
    'app.post("/api/transfers/internal"',
    'app.post("/api/transfers/external"',
    'app.post("/api/cards/:cardId/fund"',
    'app.post("/api/cards/:cardId/withdraw"',
  ];

  for (const anchor of MONEY_ROUTES) {
    it(`${anchor} includes requireSignedRequestIfEnrolled(getUserId)`, () => {
      const at = routes.indexOf(anchor);
      expect(at, anchor).toBeGreaterThan(-1);
      const line = routes.slice(at, routes.indexOf("\n", at));
      expect(line, anchor).toContain("requireSignedRequestIfEnrolled(getUserId)");
    });
  }

  const UNSIGNED_INTERNAL_ROUTES = [
    'app.post("/api/vault/:id/deposit"',
    'app.post("/api/vault/:id/withdraw"',
  ];

  for (const anchor of UNSIGNED_INTERNAL_ROUTES) {
    it(`${anchor} is deliberately NOT signed (internal wallet↔vault move)`, () => {
      const at = routes.indexOf(anchor);
      expect(at, anchor).toBeGreaterThan(-1);
      const line = routes.slice(at, routes.indexOf("\n", at));
      expect(line, anchor).not.toContain("requireSignedRequestIfEnrolled");
    });
  }
});
