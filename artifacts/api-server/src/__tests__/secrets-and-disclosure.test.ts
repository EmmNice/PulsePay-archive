/**
 * Things that leaked a credential, a customer's identity documents, or the
 * platform's configuration.
 *
 * 1. The admin 2FA one-time code was written to stdout, next to the admin's email
 *    address, on the path taken when the email provider is unconfigured or
 *    failing — and the `console.log` ran BEFORE the production guard below it. Log
 *    access is a far wider circle than admin access and is not an authentication
 *    boundary, so this reduced admin 2FA to "read the logs" on exactly the
 *    deployment state where it mattered.
 *
 * 2. Content-Security-Policy was built from a RAW `process.env.NODE_ENV`
 *    comparison while the HSTS header three lines away used the normalised
 *    `isProductionEnv`. The live deployment has run with NODE_ENV set to
 *    "production " — with a trailing space — and under that value the two
 *    disagreed: HSTS was sent while the CSP took the development branch and
 *    shipped `'unsafe-inline' 'unsafe-eval'`. The strongest XSS mitigation in the
 *    app, switched off in production by one whitespace character.
 *
 * 3. `sendSms` logged `message.slice(0, 50)`. The OTP template's prefix is 35
 *    characters, so that slice contained the whole six-digit code, printed beside
 *    the phone number it was issued to — on the branch taken whenever Termii is
 *    unconfigured, which is the state this deployment has been in. The success
 *    path logged 40 characters, i.e. five of the six digits, for every customer.
 *
 * 4. `POST /api/kyc` returned `e.message` from a 9PSB/the issuer identity call.
 *    Rejected identity calls echo the request back, so this handed the customer
 *    their own BVN, date of birth, name and phone number back over HTTP — the one
 *    route where all four are present at once.
 *
 * 5. `/api/diag/<issuer>`, `/api/diag/psb` and `/api/diag/kyc-provider` were
 *    unauthenticated. They reported which integrations were live, which were
 *    credentialed but broken, the provider's own error text verbatim, and (for
 *    9PSB) the presence of each individual environment variable. Each request also
 *    made PulsePay authenticate against a provider, so they were outbound-request
 *    amplifiers for anonymous callers.
 *
 * 6. `GET /health` returned the raw database error to anyone. A Postgres
 *    connection failure names the host, port, database and TLS mode.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");

// The `/*` must start a line — routes.ts has a line comment containing the route
// pattern "/api/admin/invites/*", and treating that as a comment opener eats 130
// lines of real code.
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const routes = read("routes/routes.ts");
const sms = read("sms.ts");
const security = read("security.ts");

describe("the admin one-time code never reaches a log", () => {
  it("does not print the code anywhere", () => {
    expect(routes).not.toContain("[ADMIN 2FA DEV] OTP for");
    expect(routes).not.toMatch(/console\.\w+\([^)]*\$\{code\}/);
  });

  it("still refuses to proceed in production when it cannot email", () => {
    const at = routes.indexOf('app.post("/api/admin/otp/send"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain("if (isProductionEnv)");
    expect(body).toContain("res.status(503)");
  });

  it("still hands a developer the code in the response outside production", () => {
    expect(routes).toContain("dev_code: code");
  });
});

describe("the production CSP is actually the production CSP", () => {
  it("no longer compares NODE_ENV by hand", () => {
    const at = security.indexOf("function buildCsp");
    const body = security.slice(at, security.indexOf("\n}", at));
    expect(body).not.toContain('process.env.NODE_ENV');
    expect(body).toContain("const isDev = !isProductionEnv;");
  });

  it("agrees with the HSTS header about what production means", () => {
    // These two used different definitions, which is how they came to disagree.
    const cspUsesShared = security.includes("const isDev = !isProductionEnv;");
    const hstsUsesShared = security.includes("if (isProductionEnv) {");
    expect(cspUsesShared && hstsUsesShared).toBe(true);
  });

  it("keeps unsafe-inline and unsafe-eval on the development branch only", () => {
    const at = security.indexOf("function buildCsp");
    const body = security.slice(at, security.indexOf("\n}", at));
    expect(body).toContain("isDev");
    expect(body).toContain("'unsafe-eval'");
    // and the non-dev branch is the bare one
    expect(body).toMatch(/isDev[\s\S]*?"'self'"/);
  });

  it("has no raw NODE_ENV comparison left in the file", () => {
    // The same untrimmed comparison also disabled adminPortalKeyGuard — the whole
    // admin-portal-key layer was off in production while reading as on.
    expect(security).not.toMatch(/process\.env\.NODE_ENV\s*[!=]==/);
  });

  it("no longer ships an admin portal key guard that never ran", () => {
    /*
     * adminPortalKeyGuard is DELETED. It was imported in app.ts and never mounted, so
     * the X-Admin-Key header the client shipped from VITE_ADMIN_KEY — inside a public
     * JavaScript bundle — was checked by nothing, while /api/diag/readiness counted it
     * as configured. A control nobody runs is worse than a known gap, because it gets
     * counted as protection.
     *
     * Its replacements both execute: adminHostGuard (admin-isolation.ts), and the
     * pulse_admin_session cookie that every admin route requires.
     */
    expect(security).not.toContain("export function adminPortalKeyGuard");
    expect(read("app.ts")).not.toContain("adminPortalKeyGuard");
    // And the client no longer ships a "secret" in its bundle. Comments stripped,
    // so the explanation naming the removed variable does not match.
    const web = fs
      .readFileSync(path.resolve(__dirname, "../../../pulsepay-web/src/pages/AdminLogin.tsx"), "utf8")
      .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(web).not.toContain("env?.VITE_ADMIN_KEY");
    expect(web).not.toContain('headers["X-Admin-Key"]');
  });
});

/**
 * The whole SMS layer, as one corpus.
 *
 * These rules used to be checked against `sms.ts` alone, which was the entire integration. Now that
 * the vendor sits behind `sms/providers/`, checking one file would leave the actual `fetch` and the
 * actual log lines unexamined — so the corpus is every file in the layer, and a NEW provider is
 * covered the moment it is added rather than when somebody remembers to extend this test.
 */
const smsLayer = (() => {
  const dir = path.resolve(__dirname, "../sms");
  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) return e.name === "__tests__" ? [] : walk(p);
      return /\.ts$/.test(e.name) ? [p] : [];
    });
  const files = [path.resolve(__dirname, "../sms.ts"), ...walk(dir)];
  return files.map((f) => ({ file: path.relative(path.resolve(__dirname, ".."), f), src: fs.readFileSync(f, "utf8") }));
})();

/** Every file that actually posts to a courier. */
const smsProviderFiles = smsLayer.filter((f) => f.file.includes("sms/providers/"));

describe("no part of an SMS body reaches a log", () => {
  it("has at least one provider, so this suite is not vacuous", () => {
    expect(smsProviderFiles.length).toBeGreaterThan(0);
  });

  it("does not slice the message into a log line, anywhere in the layer", () => {
    /*
     * The original bug: `message.slice(0, 50)`. `smsOtp()` renders a 35-character prefix before the
     * code, so a 50-character slice contained the COMPLETE six-digit OTP next to the phone number it
     * was issued for — on the branch taken whenever the provider was unconfigured.
     */
    for (const { file, src } of smsLayer) {
      // Comments stripped: the fix DOCUMENTS the old `message.slice(0, 50)` to explain what leaked,
      // and matching prose about a bug as though it were the bug makes this test lie.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, `${file} slices the message`).not.toMatch(/message\.slice\(/);
      expect(code, `${file} slices the body`).not.toMatch(/body\.slice\(/);
    }
  });

  it("never interpolates the message or body into a log call", () => {
    // Stronger than the slice check: a whole-body log is worse than a truncated one.
    for (const { file, src } of smsLayer) {
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, `${file} logs the message body`).not.toMatch(
        /console\.(log|warn|error)\([^)]*\$\{\s*(message|body|message\.body)\s*\}/,
      );
    }
  });

  it("logs a length and a masked number instead", () => {
    /*
     * The positive half of the rule: what a log line IS allowed to contain. A character count tells
     * an operator a truncated template from a missing one, which is the only thing the old slice was
     * genuinely useful for.
     *
     * Checked across the layer rather than in `sms.ts`, because the skip-branch log now lives in the
     * provider and the facade has its own.
     */
    const corpus = smsLayer.map((f) => f.src).join("\n");
    expect(corpus).toMatch(/maskPhoneForLog\(/);
    expect(corpus).toMatch(/\$\{message\.length\} chars|\$\{message\.body\.length\} chars/);
    // And every log line that reports a length must be reporting a LENGTH, not the text.
    expect(corpus).not.toMatch(/chars\)`[^`]*\$\{message\}/);
  });

  it("masks enough of the number to be useless as a list", () => {
    /*
     * One shared helper now, in `sms/phone.ts`. It was module-private to `sms.ts`, which was safe
     * with one courier and a latent divergence with two — a masking rule that differs between
     * providers leaks from whichever one got it wrong.
     */
    const phone = smsLayer.find((f) => f.file.endsWith("sms/phone.ts"));
    expect(phone, "sms/phone.ts is missing").toBeTruthy();
    expect(phone!.src).toContain('return `${digits.slice(0, 3)}•••${digits.slice(-3)}`;');
    expect(phone!.src).toContain('if (digits.length < 6) return "•••";');
  });

  it("every provider masks the number it logs, rather than logging it raw", () => {
    for (const { file, src } of smsProviderFiles) {
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      const logs = [...code.matchAll(/console\.(log|warn|error)\(([\s\S]{0,240}?)\);/g)];
      for (const [, , args] of logs) {
        if (!/\$\{/.test(args)) continue;
        // Any interpolated destination must go through the mask.
        const mentionsDestination = /\b(to|phone|normalized|message\.to)\b/.test(args);
        if (mentionsDestination) {
          expect(args, `${file} logs a destination without masking it`).toMatch(/maskPhoneForLog\(/);
        }
      }
    }
  });

  it("every provider checks the HTTP status as well as the body before reporting success", () => {
    /*
     * A non-2xx response whose body happened to carry a `message_id` was reported as delivered, and
     * `sendVerificationCode` believes the return value. Asserted per provider, because this is the
     * kind of check a second adapter is written without.
     */
    for (const { file, src } of smsProviderFiles) {
      expect(src, `${file} does not check res.ok before reporting success`).toMatch(/res\.ok\s*&&/);
    }
  });

  it("no provider puts its credential into a log line", () => {
    for (const { file, src } of smsProviderFiles) {
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      // Termii takes its key in the BODY, so a request dump would leak it.
      expect(code, `${file} may log its request body`).not.toMatch(
        /console\.\w+\([^)]*JSON\.stringify\(\s*\{[\s\S]{0,200}api_key/,
      );
      expect(code, `${file} logs an apiKey`).not.toMatch(/console\.\w+\([^)]*\$\{\s*apiKey\s*\}/);
    }
  });
});

describe("KYC failures do not echo identity documents back", () => {
  it("returns a fixed message from the Tier 1 route", () => {
    const at = routes.indexOf('res.status(500).json({ message: "Verification failed. Please try again or contact support." })');
    expect(at).toBeGreaterThan(-1);
    expect(routes).not.toContain('res.status(500).json({ message: e.message || "Verification failed" })');
  });

  it("returns a fixed message from the address route", () => {
    expect(routes).not.toContain('res.status(500).json({ message: e.message || "Address verification failed" })');
  });

  it("does not hand the customer the issuer's own words when pre-registration fails", () => {
    /*
     * Re-anchored, because this assertion was matching the wrong thing.
     *
     * It looked for the literal `scrubProviderMessage(String(err?.message ?? ""))` anywhere in
     * routes.ts, and the only occurrence of that exact string was in a card-issuer WEBHOOK
     * handler — a different code path entirely. So the test passed for the life of the webhook
     * and would have gone on passing if the pre-registration path had started echoing raw
     * provider text. When the webhook was deleted with its issuer on 2026-09-07 the test failed,
     * which is the first time it said anything about the path it is named after.
     *
     * The real property, asserted against the real path: the response carries a FIXED sentence,
     * and the provider's message goes to `recordProviderFailure`, which scrubs bearer tokens,
     * key/secret pairs and long digit runs — a rejected card registration routinely echoes the
     * submitted BVN back.
     */
    const at = routes.indexOf('code: "CARD_PREREGISTRATION_FAILED"');
    expect(at, "the card pre-registration failure branch could not be found").toBeGreaterThan(-1);

    const branch = routes.slice(Math.max(0, at - 1200), at + 400);
    expect(branch).toContain("recordProviderFailure(");
    // The fixed sentence, and nothing interpolated into it.
    expect(branch).toContain(
      'message: "Card service pre-registration failed. Please try again in a moment."',
    );
    expect(branch).not.toMatch(/message:\s*(`|.*\$\{|err\?\.message|e\.message)/);
  });
});

describe("provider diagnostics are admin-only", () => {
  /*
   * Matched on the route name appearing in the registration line, not on `app.get("<path>"`.
   *
   * These are now registered at TWO paths each — `["/api/diag/psb", "/api/admin/diag/psb"]` — because
   * the admin session cookie is scoped to `Path=/api/admin`, so a browser never sent it to
   * `/api/diag/*` and every one of these answered 401 to a signed-in super-admin. The gating property
   * this group exists to check is unchanged; only the shape of the declaration moved.
   */
  for (const route of ["psb", "kyc-provider", "swerv", "vtpass"]) {
    it(`/api/diag/${route} requires an admin`, () => {
      const decl = routes
        .split("\n")
        .find((l) => l.includes("app.get(") && l.includes(`"/api/diag/${route}"`));
      expect(decl, `/api/diag/${route} not registered`).toBeTruthy();
      expect(decl).toContain("isAuthenticated");
      expect(decl).toContain("isAdminMiddleware");
    });

    it(`/api/admin/diag/${route} is reachable and equally gated`, () => {
      /*
       * The alias is the actual fix. Without it these diagnostics cannot be opened in a browser at
       * all, which is the only way anybody uses them — and it must carry the same gate, or the fix
       * would have created an ungated copy of an admin-only endpoint.
       */
      const decl = routes
        .split("\n")
        .find((l) => l.includes("app.get(") && l.includes(`"/api/admin/diag/${route}"`));
      expect(decl, `/api/admin/diag/${route} alias missing`).toBeTruthy();
      expect(decl).toContain("isAuthenticated");
      expect(decl).toContain("isAdminMiddleware");
    });
  }

  it("leaves /api/diag/readiness public, which is deliberate", () => {
    // Booleans only, and it excludes every security-sensitive switch by design.
    const decl = routes.split("\n").find((l) => l.includes('app.get("/api/diag/readiness"'));
    expect(decl).toBeTruthy();
    expect(decl).not.toContain("isAdminMiddleware");
  });

  it("registers them after the admin middleware exists", () => {
    // They are `const` arrow functions; referencing one before its declaration is
    // a temporal-dead-zone error thrown at route-registration time, i.e. at boot.
    const middlewareAt = routes.indexOf("const isAdminMiddleware");
    for (const route of ["psb", "kyc-provider", "swerv"]) {
      expect(routes.indexOf(`"/api/diag/${route}"`), route).toBeGreaterThan(middlewareAt);
    }
  });
});

describe("the health check does not describe the database", () => {
  it("returns a status and nothing else on failure", () => {
    const at = routes.indexOf('app.get("/health"');
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).not.toContain("error: e.message");
    expect(body).toContain('res.status(503).json({ status: "degraded" })');
    expect(body).toContain("console.error");
  });
});


describe("no provider payload or auth body is echoed into a log", () => {
  // Reuses this file's `read`, whose comment-stripping is deliberately anchored to
  // line starts — see the note above it about routes.ts's "/api/admin/invites/*".
  const source = read;

  it("keeps a shape-describer available, so the next webhook has the safe option to hand", () => {
    /*
     * This used to assert one card-issuer webhook logged `describePayloadShape(data)` rather
     * than `JSON.stringify(data).slice(0, 200)`. That handler was the only place in the codebase
     * where a whole provider object reached a log unscrubbed, and the first 200 characters of a
     * JSON object are exactly its top-level fields, values included — so a routine
     * `customer.kyc.*` delivery wrote customer identity into the log, where it inherits the
     * log's retention rather than the database's.
     *
     * The handler was deleted with its issuer on 2026-09-07. The general form of the mistake is
     * covered by the sweep in the next test, which is the assertion that actually protects the
     * remaining handlers. What is pinned here is narrower and still worth pinning: the safe
     * alternative must not be deleted as "unused" the next time a webhook is written, because
     * then the sweep below is a prohibition with nothing to offer instead.
     */
    const piiMask = source("piiMask.ts");
    expect(piiMask).toContain("export function describePayloadShape(");

    /*
     * And it must describe SHAPE, not content. A version that fell back to printing values
     * would satisfy the sweep below by name while reintroducing exactly what it forbids.
     */
    expect(piiMask).toMatch(/<object>|=\$\{/);
  });

  it("no webhook or provider handler stringifies a whole body into a log", () => {
    /*
     * The general form of the same mistake, swept across the codebase. Scoped to
     * `console.*` because `JSON.stringify` of a payload into a DATABASE column is a
     * different decision — `webhook_logs` deliberately retains deliveries for
     * reconciliation, under the database's access controls and retention.
     */
    const offenders: string[] = [];
    for (const rel of ["routes/routes.ts", "psb-waas.ts", "webhooks/swervWebhook.ts"]) {
      const text = source(rel);
      const pattern = /console\.(log|error|warn|info)\([^;]*JSON\.stringify\(\s*(data|req\.body|body|payload)\b/g;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text))) {
        offenders.push(`${rel}: ${match[0].slice(0, 90)}`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it("the 9PSB auth path describes its response body instead of slicing it", () => {
    /*
     * Three diagnostics on the authenticate path interpolated `text.slice(0, 300)`.
     * That is the response to a request whose body carried username, password,
     * clientId and clientSecret — and one of them fires on a 2xx whose only fault is a
     * MISSING accessToken, i.e. on a body that plausibly holds token material under a
     * key we did not expect. Providers echo request fields in error envelopes as a
     * matter of course, so "it would have to be chatty" is a bet rather than a control.
     */
    const waas = source("psb-waas.ts");
    const authStart = waas.indexOf("async function getToken()");
    expect(authStart).toBeGreaterThan(-1);
    // The auth function ends where the next top-level declaration begins.
    const authEnd = waas.indexOf("\nexport ", authStart);
    const auth = waas.slice(authStart, authEnd > authStart ? authEnd : authStart + 4000);

    expect(auth).not.toMatch(/text\.slice\(/);
    expect(auth).toMatch(/describeAuthBody\(text\)/);
  });

  it("the credential-rejection message still names env vars, never values", () => {
    // Pre-existing property worth keeping pinned: a 401/403 from the auth endpoint
    // answers with the NAMES of the variables to check, so the sanitised branch cannot
    // regress into echoing whatever the provider said about the credentials.
    const waas = source("psb-waas.ts");
    expect(waas).toContain("Invalid credentials — check PSB_WAAS_USERNAME/PASSWORD/CLIENT_ID/CLIENT_SECRET");
  });

  it("describePayloadShape reveals names and shapes but no string values", async () => {
    const { describePayloadShape } = await import("../piiMask");

    const described = describePayloadShape({
      customerId: "cus_9f2b1c",
      bvn: "22222222222",
      firstName: "Adaeze",
      email: "adaeze@example.com",
      active: true,
      amount: 5000,
      card: { last4: "4321", pan: "4111111111111111" },
      note: null,
    });

    // Field names survive — that is the diagnostic value.
    expect(described).toContain("customerId=");
    expect(described).toContain("bvn=");
    expect(described).toContain("card={");

    // Values do not.
    expect(described).not.toContain("22222222222");
    expect(described).not.toContain("Adaeze");
    expect(described).not.toContain("adaeze@example.com");
    expect(described).not.toContain("4111111111111111");
    expect(described).not.toContain("4321");

    // Digit LENGTH is reported, because an 11-digit BVN against a 10-digit account
    // number is often the actual thing being diagnosed.
    expect(described).toContain("bvn=<11 digits>");
    // Booleans and numbers are printed: neither identifies anyone, and both are
    // usually why the line is being read.
    expect(described).toContain("active=true");
    expect(described).toContain("amount=5000");
    expect(described).toContain("note=<null>");
  });

  it("describePayloadShape does not recurse without bound", () => {
    /*
     * A webhook body is attacker-influenced in shape even when its delivery is
     * signature-gated, so unbounded recursion here would be a log-flooding primitive.
     * One level of nesting is described; below that, `<object>`.
     */
    return import("../piiMask").then(({ describePayloadShape }) => {
      const deep = { a: { b: { c: { d: "secret-value" } } } };
      const described = describePayloadShape(deep);

      expect(described).not.toContain("secret-value");
      expect(described).toContain("<object>");
    });
  });
});
