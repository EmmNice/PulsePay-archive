/*
 * A brand-new customer's journey, over real HTTP, against the real schema.
 *
 * Reported: "I intentionally stopped during registration without completing all required steps,
 * left, and was still able to enter the app." This drives the actual sign-up, verification,
 * sign-in and onboarding routes and the actual `isAuthenticated` gate that every customer route
 * goes through, on an in-process Postgres (PGlite) built from the full Drizzle schema:
 *
 *   sign up → verify email (signed in, step VERIFY) → product refused
 *   → leave (sign out) → sign in again → still refused, told where they stopped
 *   → verify phone (step PROFILE) → still refused
 *   → "About you" → COMPLETE → product open
 *
 * and then a second customer on the same phone, to show the first one's session and data do
 * not follow.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Server } from "node:http";
import express from "express";
import session from "express-session";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "j".repeat(48);
process.env.ALLOW_TEST_MODE = "true";
process.env.SANDBOX_PHONE_OTP = "654321";
delete process.env.SMS_PROVIDER;

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

const pool = {
  query: async (text: string, params?: unknown[]) => client.query(text, params as never[]),
  connect: async () => ({ query: (t: string, p?: unknown[]) => client.query(t, p as never[]), release: () => {} }),
};

vi.mock("../db", () => ({ get db() { return testDb; }, pool }));
vi.mock("../db.js", () => ({ get db() { return testDb; }, pool }));

const emailedCodes = new Map<string, string>();
vi.mock("../email", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    emailDeliverable: () => true,
    otpEmailHtml: (_name: string, code: string) => `CODE:${code}`,
  codeEmailHtml: (_purpose: string, _name: string, code: string) => `CODE:${code}`,
    sendEmail: async (opts: { to: string; html?: string }) => {
      const match = /CODE:(\d{6})/.exec(String(opts.html ?? ""));
      if (match) emailedCodes.set(String(opts.to).toLowerCase(), match[1]!);
      return { ok: true };
    },
  };
});

const SECRET = process.env.SESSION_SECRET!;
let server: Server;
let base: string;

beforeAll(async () => {
  // The whole schema, as `drizzle-kit push` would create it.
  const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "lib", "db", "package.json"));
  const kit = requireFromDb("drizzle-kit/api") as {
    generateDrizzleJson: (s: unknown) => unknown;
    generateMigration: (a: unknown, b: unknown) => Promise<string[]>;
  };
  const statements = await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema));
  for (const statement of statements) await client.exec(statement);
  await client.exec(`CREATE TABLE IF NOT EXISTS sessions (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp NOT NULL)`);

  const { USER_SESSION_COOKIE } = await import("../integrations/auth/oidcAuth.js");
  const { registerLocalAuthRoutes } = await import("../localAuth.js");
  const { registerOnboardingRoutes } = await import("../onboarding.js");
  const { isAuthenticated, getUserId } = await import("../routes/routes.js");

  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(
    session({
      name: USER_SESSION_COOKIE,
      secret: SECRET,
      store: new session.MemoryStore(),
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, secure: false },
    }),
  );
  registerLocalAuthRoutes(app);
  registerOnboardingRoutes(app, isAuthenticated, getUserId);
  // Stand-ins for the product: any customer route behind the real gate.
  app.get("/api/wallet", isAuthenticated, (req: any, res) => res.json({ owner: getUserId(req) }));
  app.get("/api/transactions", isAuthenticated, (req: any, res) => res.json({ owner: getUserId(req) }));

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}, 120_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

/** A phone: one cookie jar and one device id, like the app. */
function phone(deviceId: string) {
  let cookie = "";
  return {
    async call(method: string, path: string, body?: unknown) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "X-Device-Id": deviceId,
          "X-Pulse-Client": "mobile-android",
          "User-Agent": "PulsePay-test",
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!;
      let json: any = null;
      try {
        json = await res.json();
      } catch {}
      return { status: res.status, body: json };
    },
    forgetCookie() {
      cookie = "";
    },
  };
}

const PASSWORD = "Str0ng!Passw0rd#2026";

async function signUp(handset: ReturnType<typeof phone>, who: { email: string; phone: string; first: string }) {
  const signup = await handset.call("POST", "/api/auth/signup", {
    firstName: who.first,
    lastName: "Tester",
    email: who.email,
    phone: who.phone,
    password: PASSWORD,
    termsAccepted: true,
    deviceId: "ignored-body-device",
  });
  expect(signup.status, JSON.stringify(signup.body)).toBeLessThan(300);
  const code = emailedCodes.get(who.email);
  expect(code, "the email code was sent").toMatch(/^\d{6}$/);
  const verified = await handset.call("POST", "/api/auth/verify-otp", { email: who.email, code });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  return verified.body;
}

describe("a customer who stops mid-registration cannot use the product", () => {
  const ada = { email: "ada.journey@example.com", phone: "08031111111", first: "Ada" };
  const handset = phone("device-shared-1");
  let adaId = "";

  it("after verifying the email they are signed in, but at the VERIFY step", async () => {
    const verified = await signUp(handset, ada);
    adaId = verified.id;
    expect(verified.onboardingStep).toBe("VERIFY");
    expect(verified.phoneVerificationRequired).toBe(true);

    const me = await handset.call("GET", "/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.onboardingStep).toBe("VERIFY");
  });

  it("the product refuses them and says where they stopped", async () => {
    for (const path of ["/api/wallet", "/api/transactions"]) {
      const res = await handset.call("GET", path);
      expect(res.status, path).toBe(403);
      expect(res.body).toMatchObject({ code: "ONBOARDING_INCOMPLETE", onboardingStep: "VERIFY" });
    }
  });

  it("the registration steps stay open", async () => {
    const status = await handset.call("GET", "/api/onboarding/status");
    expect(status.status).toBe(200);
    expect(status.body.step).toBe("VERIFY");
  });

  it("leaving and signing in again resumes the registration — it does not open the app", async () => {
    expect((await handset.call("POST", "/api/auth/logout")).status).toBeLessThan(300);
    handset.forgetCookie();
    expect((await handset.call("GET", "/api/wallet")).status).toBe(401);

    const login = await handset.call("POST", "/api/auth/login", {
      email: ada.email,
      password: PASSWORD,
      deviceId: "device-shared-1",
    });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    expect(login.body.onboardingStep).toBe("VERIFY");

    const wallet = await handset.call("GET", "/api/wallet");
    expect(wallet.status).toBe(403);
    expect(wallet.body.code).toBe("ONBOARDING_INCOMPLETE");
  });

  it("verifying the phone moves them to the details step — still not the product", async () => {
    const resent = await handset.call("POST", "/api/auth/resend-otp", { email: ada.email, channel: "phone" });
    expect(resent.status, JSON.stringify(resent.body)).toBeLessThan(300);
    const code = resent.body?.sandboxCode;
    expect(code).toBe(process.env.SANDBOX_PHONE_OTP);
    const verified = await handset.call("POST", "/api/auth/verify-phone", { email: ada.email, code });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.onboardingStep).toBe("PROFILE");

    const wallet = await handset.call("GET", "/api/wallet");
    expect(wallet.status).toBe(403);
    expect(wallet.body.onboardingStep).toBe("PROFILE");
  });

  it("finishing \"About you\" opens the product", async () => {
    const profile = await handset.call("POST", "/api/onboarding/profile", {
      dateOfBirth: "2003-12-02",
      gender: "male",
      street: "12 Allen Avenue",
      city: "Warri",
      postalCode: "332101",
      state: "Delta",
      lga: "Warri South",
    });
    expect(profile.status, JSON.stringify(profile.body)).toBeLessThan(300);

    const me = await handset.call("GET", "/api/auth/me");
    expect(me.body.onboardingStep).toBe("COMPLETE");
    // Saved once, read back for reuse (BVN and Tier 2 screens prefill from this).
    expect(me.body.dateOfBirth).toBe("2003-12-02");
    expect(me.body.gender).toBe("male");
    expect(me.body.state).toBe("Delta");

    const wallet = await handset.call("GET", "/api/wallet");
    expect(wallet.status).toBe(200);
    expect(wallet.body.owner).toBe(adaId);
  });

  it("a second customer on the same phone gets their own session, never the first one's", async () => {
    await handset.call("POST", "/api/auth/logout");
    handset.forgetCookie();

    const bola = { email: "bola.journey@example.com", phone: "08032222222", first: "Bola" };
    const verified = await signUp(handset, bola);
    expect(verified.id).not.toBe(adaId);

    const me = await handset.call("GET", "/api/auth/me");
    expect(me.body.id).toBe(verified.id);
    expect(me.body.email).toBe(bola.email);
    // Bola is mid-registration: refused — and certainly not answered with Ada's data.
    const wallet = await handset.call("GET", "/api/wallet");
    expect(wallet.status).toBe(403);
    expect(JSON.stringify(wallet.body)).not.toContain(adaId);
  });
});
