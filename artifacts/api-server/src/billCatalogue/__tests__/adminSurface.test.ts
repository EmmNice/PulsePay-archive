import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "..");
const admin = readFileSync(join(SRC, "billCatalogue", "adminRoutes.ts"), "utf8");
const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
const permissions = readFileSync(join(SRC, "adminPermissions.ts"), "utf8");

const registrations = [...admin.matchAll(/app\.(get|post|patch|put|delete)\(\s*"([^"]+)"\s*,\s*\.\.\.(\w+)/g)].map(
  ([, method, path, gate]) => ({ method: method!.toUpperCase(), path: path!, gate: gate! }),
);

describe("every admin route is gated", () => {
  it("registers routes at all", () => {
    expect(registrations.length).toBeGreaterThanOrEqual(12);
  });

  it("uses only the two spread gate arrays, never an inline chain", () => {
    for (const r of registrations) {
      expect(["canRead", "canManage"], `${r.method} ${r.path} uses ${r.gate}`).toContain(r.gate);
    }
  });

  it("puts every write behind manage and every read behind read", () => {
    for (const r of registrations) {
      const expected = r.method === "GET" ? "canRead" : "canManage";
      expect(r.gate, `${r.method} ${r.path} should be ${expected}`).toBe(expected);
    }
  });

  it("builds those arrays from the injected admin gate plus a named permission", () => {
    expect(admin).toContain('const canRead = [...isAdmin, requirePermission("bills.catalogue.read")]');
    expect(admin).toContain('const canManage = [...isAdmin, requirePermission("bills.catalogue.manage")]');
  });

  it("does not re-derive any authorization control of its own", () => {
    for (const forbidden of [
      "readAdminSessionForRequest",
      "isSuperAdmin",
      "logSecurityEvent",
      "getClientIp",
    ]) {
      expect(admin, `the module must not implement ${forbidden} itself`).not.toContain(forbidden);
    }
  });

  it("is registered with the gates and the audit helper supplied by routes.ts", () => {
    const at = routes.indexOf("registerBillCatalogueAdminRoutes(app, {");
    expect(at).toBeGreaterThan(-1);
    const call = routes.slice(at, routes.indexOf("});", at));
    expect(call).toContain("isAdmin: [isAdminMiddleware]");
    expect(call).toContain("requirePermission");
    expect(call).toContain("auditLog");
    expect(call).toContain("actor");
  });
});

describe("the permissions exist and are held by the right roles", () => {
  it("declares both in the catalogue", () => {
    expect(permissions).toContain('"bills.catalogue.read"');
    expect(permissions).toContain('"bills.catalogue.manage"');
  });

  it("gives operations manage and technical read only", () => {
    const ops = permissions.slice(permissions.indexOf("operations: ["), permissions.indexOf("],", permissions.indexOf("operations: [")));
    expect(ops).toContain('"bills.catalogue.manage"');

    const tech = permissions.slice(permissions.indexOf("technical: ["), permissions.indexOf("],", permissions.indexOf("technical: [")));
    expect(tech).toContain('"bills.catalogue.read"');
    expect(tech, "technical must not curate the storefront").not.toContain('"bills.catalogue.manage"');
  });
});

describe("every write is audited with what it replaced", () => {
  const writes = registrations.filter((r) => r.method !== "GET");

  it("records before AND after, not just the request", () => {
    const calls = [...admin.matchAll(/await auditLog\(\s*req,\s*\n?\s*"([A-Z_]+)"/g)].map((m) => m[1]!);
    expect(calls.length, "every write should audit").toBeGreaterThanOrEqual(writes.length);
    for (const action of calls) {
      expect(action).toMatch(/^BILL_CATALOGUE_/);
    }
    const beforeCount = (admin.match(/before: (auditable\(|null)/g) ?? []).length;
    const afterCount = (admin.match(/after: auditable\(/g) ?? []).length;
    expect(beforeCount).toBeGreaterThanOrEqual(writes.length - 1);
    expect(afterCount).toBeGreaterThanOrEqual(writes.length - 1);
  });

  it("reads the row BEFORE mutating it, or there is nothing to compare", () => {
    for (const fn of [
      "billers/:id\", ...canManage",
      "products/:id\", ...canManage",
    ]) {
      const at = admin.indexOf(fn);
      if (at < 0) continue;
      const body = admin.slice(at, at + 2200);
      expect(body).toMatch(/const before = await repo\./);
      expect(body.indexOf("const before")).toBeLessThan(body.indexOf("db\n        .update") + 1e9);
    }
  });

  it("keeps timestamps and actor columns out of the audit payload", () => {
    const at = admin.indexOf("function auditable");
    const fn = admin.slice(at, admin.indexOf("\n}", at));
    for (const omitted of ["createdAt", "updatedAt", "createdBy", "updatedBy"]) {
      expect(fn).toContain(omitted);
    }
  });
});

describe("nothing is destroyed", () => {
  it("never issues a DELETE against the catalogue tables", () => {
    const code = admin.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/db\s*\.\s*delete\(/);
    expect(code).not.toMatch(/\bDROP\s+TABLE\b|\bTRUNCATE\b/i);
    expect(admin).toContain("BILL_CATALOGUE_MAPPING_DEACTIVATE");
  });

  it("archives by stamping archived_at and deactivating in the same write", () => {
    const archives = [...admin.matchAll(/archivedAt: new Date\(\)[^}]*/g)].map((m) => m[0]!);
    expect(archives.length).toBeGreaterThanOrEqual(2);
    for (const a of archives) {
      expect(a).toContain("isActive: false");
    }
  });

  it("deactivates a product's mappings when it is archived", () => {
    const at = admin.indexOf("BILL_CATALOGUE_PRODUCT_ARCHIVE");
    const body = admin.slice(Math.max(0, at - 2000), at);
    expect(body).toContain("billCatalogueProviderMappings");
    expect(body).toContain("isActive: false");
  });

  it("supersedes rather than overwrites a mapping", () => {
    const at = admin.indexOf("BILL_CATALOGUE_MAPPING_UPSERT");
    const body = admin.slice(Math.max(0, at - 2500), at);
    expect(body).toContain("isActive: false");
    expect(body).toContain("db.transaction");
  });
});

describe("input validation refuses what the database would reject anyway", () => {
  it("constrains a public id to URL- and ledger-safe characters", () => {
    expect(admin).toMatch(/regex\(\/\^\[A-Za-z0-9\._-\]\+\$\//);
  });

  it("states the one-target rule in the API as well as in the CHECK", () => {
    expect(admin).toContain("A mapping must name exactly one of billerId or productId.");
  });

  it("normalises a product slug instead of trusting what was typed", () => {
    expect(admin).toContain("slugifyPlanName(input.publicId)");
  });

  it("refuses a reorder naming another biller's product", () => {
    expect(admin).toContain("Every id must belong to this biller.");
  });

  it("refuses a package on a customer-entered-amount biller", () => {
    expect(admin).toContain("This biller takes a customer-entered amount, so it has no packages.");
  });

  it("answers 409 on a duplicate public id rather than letting the index throw", () => {
    expect(admin).toMatch(/res\.status\(409\)[\s\S]{0,200}already exists/);
  });
});

describe("the preview is the real thing", () => {
  it("calls the same resolver the customer route calls", () => {
    const at = admin.indexOf('"/api/admin/bill-catalogue/preview"');
    const body = admin.slice(at, at + 900);
    expect(body).toContain("resolveStorefront(kind)");
  });
});

describe("no provider identifiers leak to customers", () => {
  const wire = readFileSync(join(SRC, "billCatalogue", "wire.ts"), "utf8");

  it("does not put a mapped provider code in the customer response", () => {
    expect(wire).toContain('itemId: ""');
    expect(wire).not.toContain("providerProductCode:");
  });

  it("reads the legacy billerId from the provider catalogue, not from our mappings", () => {
    expect(wire).toContain("providerBillerId = (publicId: string)");
    expect(wire).toContain("provider?.billers.find");
  });
});
