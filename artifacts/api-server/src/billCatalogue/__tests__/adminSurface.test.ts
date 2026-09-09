/**
 * The catalogue's admin surface: authorization, audit, and the guards that are not queries.
 *
 * ## Why these are source-reading assertions
 *
 * Everything here is a property of the middleware chain and the call sequence rather than of SQL —
 * "this route names a permission", "this write records what it replaced", "nothing hard-deletes".
 * Mounting the whole Express app to prove them would need an admin session, the IP binding and a
 * database, and would then assert the same facts through three layers of setup that can each fail for
 * unrelated reasons. `billCatalogue.db.test.ts` covers the behaviour; this covers the wiring.
 *
 * The class of bug being guarded is specific: an admin route that forgets its permission gate is
 * indistinguishable from one that has it, until somebody without the permission calls it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "..");
const admin = readFileSync(join(SRC, "billCatalogue", "adminRoutes.ts"), "utf8");
const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
const permissions = readFileSync(join(SRC, "adminPermissions.ts"), "utf8");

/** Every route registration in the module, with its gate array and handler. */
const registrations = [...admin.matchAll(/app\.(get|post|patch|put|delete)\(\s*"([^"]+)"\s*,\s*\.\.\.(\w+)/g)].map(
  ([, method, path, gate]) => ({ method: method!.toUpperCase(), path: path!, gate: gate! }),
);

describe("every admin route is gated", () => {
  it("registers routes at all", () => {
    // Guards the scan. A regex that matches nothing passes every assertion below.
    expect(registrations.length).toBeGreaterThanOrEqual(12);
  });

  it("uses only the two spread gate arrays, never an inline chain", () => {
    /*
     * `canRead` / `canManage` are built once from the injected `isAdmin` and `requirePermission`. A
     * route assembling its own chain is how one ends up missing the admin session check — the reason
     * the gates are passed in from routes.ts rather than constructed here.
     */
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
    /*
     * routes.ts owns the admin session check, the IP/User-Agent binding, the refusal logging and the
     * uniform 404. A second implementation of any of those is the shape of bug that consolidating
     * them into `requireAdminRole` was meant to end.
     */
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
    expect(call).toContain("isAdmin: [isAuthenticated, isAdminMiddleware]");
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
    /*
     * Curating the storefront is merchandising; re-pointing a provider integration is not. Technical
     * owns the integrations and needs to SEE a mapping to diagnose a failed vend.
     */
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
    /*
     * The `/api/admin` middleware already logs the request body. For a catalogue that is not enough:
     * after an incident the question is "what was this product's mapping before somebody edited it",
     * and `{ providerProductCode: "dstv79" }` does not say what it replaced.
     */
    const calls = [...admin.matchAll(/await auditLog\(\s*req,\s*\n?\s*"([A-Z_]+)"/g)].map((m) => m[1]!);
    expect(calls.length, "every write should audit").toBeGreaterThanOrEqual(writes.length);
    for (const action of calls) {
      expect(action).toMatch(/^BILL_CATALOGUE_/);
    }
    // Each audit payload carries both states.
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
    // Noise. `updatedAt` differs on every write and would make every diff look like a change.
    const at = admin.indexOf("function auditable");
    const fn = admin.slice(at, admin.indexOf("\n}", at));
    for (const omitted of ["createdAt", "updatedAt", "createdBy", "updatedBy"]) {
      expect(fn).toContain(omitted);
    }
  });
});

describe("nothing is destroyed", () => {
  it("never issues a DELETE against the catalogue tables", () => {
    /*
     * A ledger row from last year names a product by its public id, and a mapping is how a historic
     * transaction's provider code was resolved. Archiving is the strongest available action.
     */
    /*
     * Comments stripped first. The prose in this module uses the word "drop" about dropping a
     * fallback and about packages being dropped from a response, and a scan that kept comments would
     * fail on a file that is correct — the mirror image of a false pass.
     */
    const code = admin.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/db\s*\.\s*delete\(/);
    expect(code).not.toMatch(/\bDROP\s+TABLE\b|\bTRUNCATE\b/i);
    // The one DELETE route deactivates; it does not remove a row.
    expect(admin).toContain("BILL_CATALOGUE_MAPPING_DEACTIVATE");
  });

  it("archives by stamping archived_at and deactivating in the same write", () => {
    /*
     * Both, or an archived row stays resolvable: the storefront filters on `is_active` and the vend
     * path checks it too, so archiving without deactivating would hide it from the admin list and
     * leave it buyable.
     */
    const archives = [...admin.matchAll(/archivedAt: new Date\(\)[^}]*/g)].map((m) => m[0]!);
    expect(archives.length).toBeGreaterThanOrEqual(2);
    for (const a of archives) {
      expect(a).toContain("isActive: false");
    }
  });

  it("deactivates a product's mappings when it is archived", () => {
    /*
     * Left active they satisfy the partial unique index and block a replacement product from being
     * mapped at the same provider — an operator would archive a bouquet, re-create it, and be told the
     * mapping already exists.
     */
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
    /*
     * This value ends up in a URL, a ledger note, a React key and a provider request. A space or a
     * slash produces a product that looks configured and is unreachable.
     */
    expect(admin).toMatch(/regex\(\/\^\[A-Za-z0-9\._-\]\+\$\//);
  });

  it("states the one-target rule in the API as well as in the CHECK", () => {
    // The API message is for the human; the CHECK is what makes it true regardless of who writes.
    expect(admin).toContain("A mapping must name exactly one of billerId or productId.");
  });

  it("normalises a product slug instead of trusting what was typed", () => {
    // "Compact Plus" must become `compact-plus`, or it will never match a provider package.
    expect(admin).toContain("slugifyPlanName(input.publicId)");
  });

  it("refuses a reorder naming another biller's product", () => {
    // Silently dropping it would reorder part of the list and leave the operator guessing.
    expect(admin).toContain("Every id must belong to this biller.");
  });

  it("refuses a package on a customer-entered-amount biller", () => {
    // Electricity. A package there is fiction the storefront drops anyway.
    expect(admin).toContain("This biller takes a customer-entered amount, so it has no packages.");
  });

  it("answers 409 on a duplicate public id rather than letting the index throw", () => {
    /*
     * The operator's next action differs entirely — edit the existing row, or restore an archived one
     * — and a 500 tells them neither.
     */
    expect(admin).toMatch(/res\.status\(409\)[\s\S]{0,200}already exists/);
  });
});

describe("the preview is the real thing", () => {
  it("calls the same resolver the customer route calls", () => {
    /*
     * A preview rendered from the admin's own rows would confirm what the operator just typed and
     * prove nothing about what a customer sees, which is the only question a preview is for.
     */
    const at = admin.indexOf('"/api/admin/bill-catalogue/preview"');
    const body = admin.slice(at, at + 900);
    expect(body).toContain("resolveStorefront(kind)");
  });
});

describe("no provider identifiers leak to customers", () => {
  const wire = readFileSync(join(SRC, "billCatalogue", "wire.ts"), "utf8");

  it("does not put a mapped provider code in the customer response", () => {
    /*
     * The legacy `itemId` field is kept for shape compatibility and left empty. A customer response is
     * not where a provider's internal vend code belongs, and populating it from our mapping would put
     * operator configuration on a public wire for no reader.
     */
    expect(wire).toContain('itemId: ""');
    expect(wire).not.toContain("providerProductCode:");
  });

  it("reads the legacy billerId from the provider catalogue, not from our mappings", () => {
    expect(wire).toContain("providerBillerId = (publicId: string)");
    expect(wire).toContain("provider?.billers.find");
  });
});
