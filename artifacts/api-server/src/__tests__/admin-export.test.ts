import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { neutraliseCsvFormula, MAX_EXPORT_DAYS } = await import("../security.js");

const routes = fs.readFileSync(path.resolve(__dirname, "..", "routes", "routes.ts"), "utf8");
const handler = (() => {
  const at = routes.indexOf('app.get("/api/admin/export"');
  return routes.slice(at, routes.indexOf('app.post("/api/admin/temporary-invites"', at));
})();

describe("CSV formula neutralising", () => {
  it("prefixes cells a spreadsheet would run as a formula", () => {
    for (const cell of ['=HYPERLINK("http://x","y")', "+1+1", "-2+3", "@SUM(A1)", "\t=1", "\r=1"]) {
      expect(neutraliseCsvFormula(cell), cell).toBe(`'${cell}`);
    }
  });

  it("leaves ordinary text and numbers alone", () => {
    for (const cell of ["Ada Obi", "1500.00", "ada@example.com", "", "Transfer to Ada"]) {
      expect(neutraliseCsvFormula(cell), cell).toBe(cell);
    }
  });
});

describe("GET /api/admin/export", () => {
  it("is limited to finance, compliance and super admins, not every staff role", () => {
    const decl = routes.split("\n").find((l) => l.includes('app.get("/api/admin/export"'))!;
    expect(decl).toContain("isExportAdminMiddleware");
    expect(decl).toContain("exportLimiter");
    expect(decl).not.toMatch(/\bisAdminMiddleware\b/);

    const at = routes.indexOf("const isExportAdminMiddleware");
    const gate = routes.slice(at, routes.indexOf("\n", at));
    expect(gate).toContain("isSuperAdmin");
    expect(gate).toContain("isFinanceAdmin");
    expect(gate).toContain("isComplianceAdmin");
    expect(gate).not.toContain("isSupportAdmin");
  });

  it("caps the period and writes every cell through the formula guard", () => {
    expect(MAX_EXPORT_DAYS).toBeLessThanOrEqual(366);
    expect(handler).toContain("MAX_EXPORT_DAYS");
    expect(handler).toContain(".map(csvCell)");
    expect(handler).not.toContain('`"${String(v).replace');
  });

  it("records each export in the audit log", () => {
    expect(handler).toContain('auditLog(req, "DATA_EXPORT"');
  });
});
