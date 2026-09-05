/**
 * The transfer-PIN reset code is a real credential and must be stored like one.
 *
 * ## What was wrong
 *
 * `otp_verifications` was replaced by `contact_verifications` because, in the words
 * of its own schema docblock: codes were stored in PLAIN TEXT, there was NO ATTEMPT
 * COUNTER, and it was keyed by email string rather than user id. Every one-time code
 * in the product was migrated off it — except the one guarding the money.
 *
 * `POST /api/pin/reset-verify` compared `record.code !== otp` against the stored
 * plaintext, counted nothing, and carried no rate limiter of its own, so only the
 * global 120 req/min/IP applied. A wrong guess left the row intact. That makes a
 * six-digit space walkable at roughly 1,200 guesses per ten-minute code, with
 * unlimited fresh codes and no per-account brake at all — so an attacker holding the
 * password but NOT the mailbox could defeat the emailed second factor by grinding,
 * which is the entire thing that factor exists to prevent. Setting a transfer PIN is
 * authorisation to move money.
 *
 * There was a second, quieter defect. `/api/pin/reset-request` wrote into the same
 * email-keyed table that `/api/auth/verify-otp` read from as a "legacy fallback",
 * whose comment claimed "nothing writes there any more". It was false. Two different
 * purposes — proving you own an email address, and resetting the PIN that authorises
 * payments — shared one namespace, so a code issued for one could be spent on the
 * other.
 *
 * ## What these tests pin
 *
 * The code now goes through `contactVerification`'s `PIN_RESET` channel, which
 * already has bcrypt storage, a five-attempt counter incremented in SQL, single-use
 * consumption and expiry. So these tests assert the properties that are specific to
 * having done it that way: that the channel is genuinely isolated from the signup
 * channel, that the sandbox phone bypass cannot reach it, that the routes carry both
 * an account-scoped and an IP-scoped limiter, and that nothing anywhere still touches
 * the plaintext table.
 *
 * The counter and consumption mechanics themselves are already proven against real
 * Postgres by attempt-counters-atomic.test.ts and are not duplicated here.
 */

import fs from "fs";
import path from "path";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

/** Captures what was emailed, so the subject line can be asserted. */
const sentEmails: Array<{ to: string; subject: string }> = [];
vi.mock("../email.js", () => ({
  sendEmail: async (opts: { to: string; subject: string }) => {
    sentEmails.push({ to: opts.to, subject: opts.subject });
    return { ok: true };
  },
  otpEmailHtml: () => "",
}));
vi.mock("../sms.js", () => ({
  sendSms: async () => ({ ok: true }),
  smsDeliverable: () => true,
  smsOtp: () => "",
}));

const { issueCode, verifyCode, MAX_ATTEMPTS } = await import("../contactVerification.js");

const SRC = path.resolve(__dirname, "..");

/** Source with comments stripped — the prose quotes the shapes being forbidden. */
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const USER = "u1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE contact_verifications (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      channel varchar NOT NULL,
      destination varchar NOT NULL,
      code_hash varchar NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      expires_at timestamp NOT NULL,
      consumed_at timestamp,
      created_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  delete process.env.SANDBOX_PHONE_OTP;
  delete process.env.TERMII_API_KEY;
  sentEmails.length = 0;
  await client.exec(`DELETE FROM contact_verifications;`);
});

async function rows(channel?: string) {
  const r = channel
    ? await client.query<any>(`SELECT * FROM contact_verifications WHERE channel = $1`, [channel])
    : await client.query<any>(`SELECT * FROM contact_verifications`);
  return r.rows;
}

describe("the PIN-reset code is stored like a credential", () => {
  it("is never written in plain text", async () => {
    /*
     * The headline defect. A database read — a backup, a support query, an injection —
     * must not hand over a live code that sets the PIN authorising payments.
     */
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });

    const [row] = await rows("PIN_RESET");
    expect(row.code_hash).toMatch(/^\$2[aby]\$/); // a bcrypt digest, not six digits
    expect(row.code_hash).not.toMatch(/^\d{6}$/);
    expect(row).not.toHaveProperty("code");
  });

  it("counts wrong guesses and dies, so the six-digit space cannot be walked", async () => {
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });

    for (let i = 1; i <= MAX_ATTEMPTS; i += 1) {
      const outcome = (await verifyCode({ userId: USER, channel: "PIN_RESET", code: "000000" })) as any;
      expect(outcome.ok, `guess ${i}`).toBe(false);
      expect(outcome.code, `guess ${i}`).toBe("INCORRECT");
      expect(outcome.attemptsLeft, `guess ${i}`).toBe(MAX_ATTEMPTS - i);
    }

    // Dead, not merely wrong: a sixth guess cannot be made at all.
    expect((await verifyCode({ userId: USER, channel: "PIN_RESET", code: "000000" })) as any)
      .toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });

  it("cannot be replayed once it has been spent", async () => {
    /*
     * A PIN reset revokes every session, so an attacker who observes a legitimate
     * reset must not be able to re-spend the same code afterwards to set a PIN of
     * their own.
     */
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });
    const [row] = await rows("PIN_RESET");
    // Learn the code the only legitimate way a test can: by planting a known hash.
    const bcrypt = (await import("bcryptjs")).default;
    await client.query(`UPDATE contact_verifications SET code_hash = $1 WHERE id = $2`, [
      await bcrypt.hash("424242", 4),
      row.id,
    ]);

    expect(await verifyCode({ userId: USER, channel: "PIN_RESET", code: "424242" })).toEqual({ ok: true });
    expect((await verifyCode({ userId: USER, channel: "PIN_RESET", code: "424242" })) as any)
      .toMatchObject({ ok: false, code: "NO_CODE" });
  });
});

describe("the PIN-reset channel is isolated from the signup channel", () => {
  it("a PIN-reset code cannot satisfy an email verification, or the reverse", async () => {
    /*
     * The namespace collision, stated as a test. Under `otp_verifications` both
     * purposes were keyed by the same email string, so this separation did not exist:
     * a code emailed to reset a PIN could be posted to the signup verifier, and a
     * signup code could be posted to the PIN reset.
     */
    const bcrypt = (await import("bcryptjs")).default;
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });
    await issueCode({ userId: USER, channel: "EMAIL", destination: "a@b.com" });

    const pinRow = (await rows("PIN_RESET"))[0];
    const emailRow = (await rows("EMAIL"))[0];
    await client.query(`UPDATE contact_verifications SET code_hash = $1 WHERE id = $2`, [
      await bcrypt.hash("111111", 4),
      pinRow.id,
    ]);
    await client.query(`UPDATE contact_verifications SET code_hash = $1 WHERE id = $2`, [
      await bcrypt.hash("222222", 4),
      emailRow.id,
    ]);

    // Each code works only on the channel it was issued for.
    expect((await verifyCode({ userId: USER, channel: "EMAIL", code: "111111" })) as any).toMatchObject({ ok: false });
    expect((await verifyCode({ userId: USER, channel: "PIN_RESET", code: "222222" })) as any).toMatchObject({ ok: false });
    expect(await verifyCode({ userId: USER, channel: "PIN_RESET", code: "111111" })).toEqual({ ok: true });
    expect(await verifyCode({ userId: USER, channel: "EMAIL", code: "222222" })).toEqual({ ok: true });
  });

  it("requesting a PIN reset does not invalidate a pending email verification", async () => {
    /*
     * `issueCode` supersedes per channel. If it superseded per user, a customer
     * half-way through verifying their email address would silently lose that code by
     * asking to reset their PIN — and would be told the code they were holding was
     * wrong.
     */
    await issueCode({ userId: USER, channel: "EMAIL", destination: "a@b.com" });
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });

    expect(await rows("EMAIL")).toHaveLength(1);
    expect(await rows("PIN_RESET")).toHaveLength(1);
  });

  it("uses a distinct email subject, so the two codes cannot be confused", async () => {
    /*
     * Not cosmetic. If both codes arrived under "Your PulsePay verification code", an
     * attacker who can trigger a PIN reset could phone the customer, describe the
     * email as a routine confirmation, and be read the code that resets the PIN
     * guarding their money. A subject naming the actual consequence is what makes
     * that lie contradict the evidence in the customer's inbox.
     */
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });
    await issueCode({ userId: USER, channel: "EMAIL", destination: "a@b.com" });

    const [pinEmail, verifyEmail] = sentEmails;
    expect(pinEmail.subject).toMatch(/PIN Reset/i);
    expect(verifyEmail.subject).toMatch(/verification code/i);
    expect(pinEmail.subject).not.toBe(verifyEmail.subject);
  });
});

describe("the sandbox phone bypass cannot reach a PIN reset", () => {
  it("refuses the fixed sandbox code on the PIN_RESET channel", async () => {
    /*
     * `sandboxPhoneCode()` returns a FIXED, documented, defaulted code ("1234")
     * whenever no SMS provider is configured. It is gated on `channel === "PHONE"`.
     * Now that a money-critical channel shares `verifyCode`, that gate is load-bearing:
     * if it were keyed on transport, or widened, a published constant would reset the
     * transfer PIN of every account on any deployment without Termii.
     */
    const bcrypt = (await import("bcryptjs")).default;
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });
    const [row] = await rows("PIN_RESET");
    await client.query(`UPDATE contact_verifications SET code_hash = $1 WHERE id = $2`, [
      await bcrypt.hash("999999", 4),
      row.id,
    ]);

    process.env.SANDBOX_PHONE_OTP = "1234";
    const outcome = (await verifyCode({ userId: USER, channel: "PIN_RESET", code: "1234" })) as any;

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("INCORRECT");
    // And it burned an attempt rather than being treated as a special case.
    expect(Number((await rows("PIN_RESET"))[0].attempts)).toBe(1);
  });

  it("is gated on the channel rather than on the delivery transport", () => {
    const source = read("contactVerification.ts");
    expect(source).toContain('opts.channel === "PHONE" ? sandboxPhoneCode() : null');
  });
});

describe("the plaintext table is retired", () => {
  it("no source file reads or writes otp_verifications any more", () => {
    /*
     * The table's replacement shipped long ago; the PIN reset was the last writer, and
     * the signup "legacy fallback" was the last reader. With both gone the plaintext
     * credential table has no code path at all and the column can be dropped.
     */
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") continue;
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        const text = read(path.relative(SRC, full));
        if (/\botpVerifications\b/.test(text)) offenders.push(path.relative(SRC, full));
      }
    };
    walk(SRC);

    expect(offenders).toEqual([]);
  });

  it("the signup verifier no longer has a plaintext fallback", () => {
    const localAuth = read("localAuth.ts");
    // The specific shape: a `===` comparison against a stored code, with no counter.
    expect(localAuth).not.toMatch(/legacy\.code === String\(code\)/);
  });
});

describe("both PIN-reset routes are throttled per account and per address", () => {
  const routes = read("routes/routes.ts");

  function middlewareFor(routePath: string): string {
    const at = routes.indexOf(`app.post("${routePath}"`);
    expect(at, `${routePath} could not be located`).toBeGreaterThan(-1);
    return routes.slice(at, routes.indexOf("async (req", at));
  }

  it.each(["/api/pin/reset-request", "/api/pin/reset-verify"])(
    "%s carries financialLimiter and otpLimiter",
    (routePath) => {
      /*
       * Both, deliberately. `financialLimiter` is keyed by USER ID and `otpLimiter` by
       * IP: an IP-scoped limit alone is defeated by rotating addresses, and an
       * account-scoped limit alone lets one host work through many accounts in
       * parallel. Neither is sufficient by itself, which is why the absence of both was
       * the exploitable part.
       */
      const middleware = middlewareFor(routePath);
      expect(middleware).toContain("isAuthenticated");
      expect(middleware).toContain("financialLimiter");
      expect(middleware).toContain("otpLimiter");
    },
  );

  it("the verify route delegates to verifyCode rather than comparing a stored code", () => {
    const at = routes.indexOf('app.post("/api/pin/reset-verify"');
    const handler = routes.slice(at, at + 3000);
    expect(handler).toContain('verifyCode({ userId, channel: "PIN_RESET"');
    // The old shape must not come back in any form.
    expect(handler).not.toMatch(/record\.code !==/);
  });

  it("still revokes every session, exempting none", () => {
    /*
     * Pre-existing behaviour that must survive the refactor: proof of email access is
     * not proof that the session in front of us belongs to the account holder, so a PIN
     * reset kills the caller's session too. Regressing this would turn the reset into
     * the attacker's own PIN change.
     */
    const at = routes.indexOf('app.post("/api/pin/reset-verify"');
    const handler = routes.slice(at, at + 4000);
    const call = handler.slice(handler.indexOf("applyTransferHold("));
    expect(call.slice(0, call.indexOf(");") + 1)).not.toMatch(/currentSid/);
  });

  it("the identity-OTP dispatch route is throttled too", () => {
    /*
     * `/api/kyc/verify-otp` was capped at 5/10 min while `/api/kyc/tier1` — the route
     * that makes the provider SEND the OTP — had only the global 120/min, so the send
     * side was two orders of magnitude looser than the check side.
     */
    expect(middlewareFor("/api/kyc/tier1")).toContain("otpLimiter");
  });
});
