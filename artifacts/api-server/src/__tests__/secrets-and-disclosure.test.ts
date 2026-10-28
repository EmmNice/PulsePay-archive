import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");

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
    const cspUsesShared = security.includes("const isDev = !isProductionEnv;");
    const hstsUsesShared = security.includes("if (isProductionEnv) {");
    expect(cspUsesShared && hstsUsesShared).toBe(true);
  });

  it("keeps unsafe-inline and unsafe-eval on the development branch only", () => {
    const at = security.indexOf("function buildCsp");
    const body = security.slice(at, security.indexOf("\n}", at));
    expect(body).toContain("isDev");
    expect(body).toContain("'unsafe-eval'");
    expect(body).toMatch(/isDev[\s\S]*?"'self'"/);
  });

  it("has no raw NODE_ENV comparison left in the file", () => {
    expect(security).not.toMatch(/process\.env\.NODE_ENV\s*[!=]==/);
  });

  it("no longer ships an admin portal key guard that never ran", () => {
    expect(security).not.toContain("export function adminPortalKeyGuard");
    expect(read("app.ts")).not.toContain("adminPortalKeyGuard");
    const web = fs
      .readFileSync(path.resolve(__dirname, "../../../pulsepay-web/src/pages/AdminLogin.tsx"), "utf8")
      .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^[ \t]*\/\/.*$/gm, "");
    expect(web).not.toContain("env?.VITE_ADMIN_KEY");
    expect(web).not.toContain('headers["X-Admin-Key"]');
  });
});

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

const smsProviderFiles = smsLayer.filter((f) => f.file.includes("sms/providers/"));

describe("no part of an SMS body reaches a log", () => {
  it("has at least one provider, so this suite is not vacuous", () => {
    expect(smsProviderFiles.length).toBeGreaterThan(0);
  });

  it("does not slice the message into a log line, anywhere in the layer", () => {
    for (const { file, src } of smsLayer) {
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, `${file} slices the message`).not.toMatch(/message\.slice\(/);
      expect(code, `${file} slices the body`).not.toMatch(/body\.slice\(/);
    }
  });

  it("never interpolates the message or body into a log call", () => {
    for (const { file, src } of smsLayer) {
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, `${file} logs the message body`).not.toMatch(
        /console\.(log|warn|error)\([^)]*\$\{\s*(message|body|message\.body)\s*\}/,
      );
    }
  });

  it("logs a length and a masked number instead", () => {
    const corpus = smsLayer.map((f) => f.src).join("\n");
    expect(corpus).toMatch(/maskPhoneForLog\(/);
    expect(corpus).toMatch(/\$\{message\.length\} chars|\$\{message\.body\.length\} chars/);
    expect(corpus).not.toMatch(/chars\)`[^`]*\$\{message\}/);
  });

  it("masks enough of the number to be useless as a list", () => {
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
        const mentionsDestination = /\b(to|phone|normalized|message\.to)\b/.test(args);
        if (mentionsDestination) {
          expect(args, `${file} logs a destination without masking it`).toMatch(/maskPhoneForLog\(/);
        }
      }
    }
  });

  it("every provider checks the HTTP status as well as the body before reporting success", () => {
    for (const { file, src } of smsProviderFiles) {
      expect(src, `${file} does not check res.ok before reporting success`).toMatch(/res\.ok\s*&&/);
    }
  });

  it("no provider puts its credential into a log line", () => {
    for (const { file, src } of smsProviderFiles) {
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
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
    const at = routes.indexOf('code: "CARD_PREREGISTRATION_FAILED"');
    expect(at, "the card pre-registration failure branch could not be found").toBeGreaterThan(-1);

    const branch = routes.slice(Math.max(0, at - 1200), at + 400);
    expect(branch).toContain("recordProviderFailure(");
    expect(branch).toContain(
      'message: "Card service pre-registration failed. Please try again in a moment."',
    );
    expect(branch).not.toMatch(/message:\s*(`|.*\$\{|err\?\.message|e\.message)/);
  });
});

describe("provider diagnostics are admin-only", () => {
  for (const route of ["psb", "kyc-provider", "swerv"]) {
    it(`/api/diag/${route} requires an admin`, () => {
      const decl = routes
        .split("\n")
        .find((l) => l.includes("app.get(") && l.includes(`"/api/diag/${route}"`));
      expect(decl, `/api/diag/${route} not registered`).toBeTruthy();
      expect(decl).toContain("isAdminMiddleware");
    });

    it(`/api/admin/diag/${route} is reachable and equally gated`, () => {
      const decl = routes
        .split("\n")
        .find((l) => l.includes("app.get(") && l.includes(`"/api/admin/diag/${route}"`));
      expect(decl, `/api/admin/diag/${route} alias missing`).toBeTruthy();
      expect(decl).toContain("isAdminMiddleware");
    });
  }

  it("no longer registers the retired VTpass diagnostics", () => {
    expect(routes).not.toContain('"/api/diag/vtpass"');
    expect(routes).not.toContain('"/api/admin/diag/vtpass"');
  });

  it("leaves /api/diag/readiness public, which is deliberate", () => {
    const decl = routes.split("\n").find((l) => l.includes('app.get("/api/diag/readiness"'));
    expect(decl).toBeTruthy();
    expect(decl).not.toContain("isAdminMiddleware");
  });

  it("registers them after the admin middleware exists", () => {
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
  const source = read;

  it("keeps a shape-describer available, so the next webhook has the safe option to hand", () => {
    const piiMask = source("piiMask.ts");
    expect(piiMask).toContain("export function describePayloadShape(");

    expect(piiMask).toMatch(/<object>|=\$\{/);
  });

  it("no webhook or provider handler stringifies a whole body into a log", () => {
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
    const waas = source("psb-waas.ts");
    const authStart = waas.indexOf("async function getToken()");
    expect(authStart).toBeGreaterThan(-1);
    const authEnd = waas.indexOf("\nexport ", authStart);
    const auth = waas.slice(authStart, authEnd > authStart ? authEnd : authStart + 4000);

    expect(auth).not.toMatch(/text\.slice\(/);
    expect(auth).toMatch(/describeAuthBody\(text\)/);
  });

  it("the credential-rejection message still names env vars, never values", () => {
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

    expect(described).toContain("customerId=");
    expect(described).toContain("bvn=");
    expect(described).toContain("card={");

    expect(described).not.toContain("22222222222");
    expect(described).not.toContain("Adaeze");
    expect(described).not.toContain("adaeze@example.com");
    expect(described).not.toContain("4111111111111111");
    expect(described).not.toContain("4321");

    expect(described).toContain("bvn=<11 digits>");
    expect(described).toContain("active=true");
    expect(described).toContain("amount=5000");
    expect(described).toContain("note=<null>");
  });

  it("describePayloadShape does not recurse without bound", () => {
    return import("../piiMask").then(({ describePayloadShape }) => {
      const deep = { a: { b: { c: { d: "secret-value" } } } };
      const described = describePayloadShape(deep);

      expect(described).not.toContain("secret-value");
      expect(described).toContain("<object>");
    });
  });
});
