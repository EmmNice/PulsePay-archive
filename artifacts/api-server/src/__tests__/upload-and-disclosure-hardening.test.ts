import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
const routes = read("routes/routes.ts");

const handlerOf = (signature: string, length = 4000) => {
  const at = routes.indexOf(signature);
  expect(at, signature).toBeGreaterThan(-1);
  return routes.slice(at, at + length);
};

describe("public readiness endpoint", () => {
  it("returns only the readiness summary", () => {
    const body = handlerOf('app.get("/api/diag/readiness"', 400);
    expect(body).toContain("res.json({ ready: report.ready, blockingCount: report.blockingCount })");
  });

  it("serves the full report to staff only", () => {
    const decl = routes.split("\n").find((l) => l.includes('app.get("/api/admin/diag/readiness"'));
    expect(decl).toContain("isAdminMiddleware");
  });
});

describe("avatar uploads", () => {
  it("derives the image type from the bytes and refuses anything but JPG, PNG or WebP", () => {
    const body = handlerOf('app.post("/api/auth/profile/avatar"', 1500);
    expect(body).toContain("sniffDocumentFormat(req.file.buffer)");
    expect(body).toContain("contentTypeForFormat(format)");
    expect(body).not.toContain("req.file.mimetype");
  });

  it("accepts only a preset avatar or a base64 raster image as an avatar URL", () => {
    const body = handlerOf('app.patch("/api/auth/profile/avatar-url"', 1200);
    expect(body).toContain("data:image\\/(png|jpeg|webp);base64,");
    expect(body).not.toContain('avatarUrl.startsWith("data:")');
  });
});

describe("document uploads check the file contents", () => {
  for (const route of [
    'app.post("/api/kyc/address/upload"',
    '"/api/kyc/tier3-vip-request"',
  ]) {
    it(route, () => {
      const at = routes.indexOf(route);
      expect(at, route).toBeGreaterThan(-1);
      const body = routes.slice(at, at + 6000);
      expect(body).toContain("validateDocumentBytes(req.file.buffer");
    });
  }

  it("the limit-upgrade document is served with nosniff", () => {
    const body = handlerOf('app.get("/api/limit-upgrade/docs/:token"', 1200);
    expect(body).toContain('"X-Content-Type-Options", "nosniff"');
  });
});

describe("wallet credits", () => {
  it("creditWallet refuses NaN and Infinity, like debitWallet", () => {
    const storage = read("storage.ts");
    const at = storage.indexOf("async creditWallet(");
    expect(storage.slice(at, at + 600)).toContain("!Number.isFinite(amount) || amount <= 0");
  });
});

describe("staff console sign-in", () => {
  const staff = read("staff/staffRoutes.ts");

  it("limits failed sign-ins per account as well as per IP", () => {
    const decl = staff.split("\n").find((l) => l.includes('app.post("/api/staff/auth/login"'));
    expect(decl).toContain("authLimiter");
    expect(decl).toContain("accountLoginLimiter");
    expect(staff).toContain("keyGenerator: (req) => normaliseEmail(req.body?.email)");
  });

  it("puts /api/staff behind the same IP allowlist as /api/admin", () => {
    const register = staff.slice(staff.indexOf("export function registerStaffRoutes"));
    const allowlistAt = register.indexOf('"/api/staff",\n    adminIpAllowlist(');
    const firstRouteAt = register.indexOf("app.post(");
    expect(allowlistAt).toBeGreaterThan(-1);
    expect(allowlistAt).toBeLessThan(firstRouteAt);
  });
});
