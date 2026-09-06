/**
 * "Card Admin" was a selectable option in the invite panel, and was accepted
 * by the accept-invite handler, but the invite-CREATION route rejected it as
 * an invalid role — so choosing it in the panel produced a 400 with no way to
 * actually onboard a card-support teammate through the invite flow at all.
 *
 * Source-level: the invite endpoints are large inline Express handlers in
 * routes.ts rather than independently importable functions, the same
 * situation the rest of this test suite already handles for that file.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const SRC = path.resolve(__dirname, "..");
const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");
const adminTsx = fs.readFileSync(
  path.resolve(SRC, "../../pulsepay-web/src/pages/Admin.tsx"),
  "utf8",
);

describe("the role the invite panel offers is a role the server will create", () => {
  it("card_admin is one of the options the panel actually offers", () => {
    // Confirms the bug's premise: the option genuinely exists in the UI, so
    // this is not a hypothetical role nobody could select.
    expect(adminTsx).toContain('<option value="card_admin">Card Admin</option>');
  });

  it("POST /api/admin/invites accepts card_admin", () => {
    const start = routes.indexOf('app.post("/api/admin/invites"');
    const block = routes.slice(start, start + 2000);
    const checkStart = block.indexOf("if (![");
    expect(checkStart, "role-validation line not found in the expected window").toBeGreaterThan(-1);
    const check = block.slice(checkStart, block.indexOf(");", checkStart));
    expect(check).toContain('"card_admin"');
  });

  it("accept-invite already knew how to grant card_admin — this is the half that was missing", () => {
    /*
     * Bounded by the END of the handler rather than by a byte count.
     *
     * This read `slice(start, start + 2500)`, which stopped reaching the role flags as soon as anything
     * was inserted above them — the staffing-record check, in this case. A magic window makes a source
     * assertion fail for a reason that has nothing to do with the property it is testing, which is the
     * fastest way to teach somebody to widen the number without reading why.
     */
    const start = routes.indexOf('app.post("/api/admin/invites/accept"');
    expect(start, "accept-invite handler not found").toBeGreaterThan(-1);
    const nextRoute = routes.indexOf("\n  app.", start + 10);
    const block = routes.slice(start, nextRoute > start ? nextRoute : undefined);
    expect(block).toContain('invite.role === "card_admin"');
    expect(block).toContain("isCardAdminRole");
  });

  it("every role the panel can select is one the server will create", () => {
    const roleOptions = [...adminTsx.matchAll(/<option value="(\w+)">/g)]
      .map((m) => m[1])
      .filter((v) => ["admin", "super_admin", "finance_admin", "support_admin", "card_admin"].includes(v));
    expect(roleOptions.length).toBeGreaterThan(0);

    const start = routes.indexOf('app.post("/api/admin/invites"');
    const block = routes.slice(start, start + 2000);
    const checkStart = block.indexOf("if (![");
    const check = block.slice(checkStart, block.indexOf(");", checkStart));

    for (const role of roleOptions) {
      expect(check, `"${role}" offered in the panel but rejected by the server`).toContain(`"${role}"`);
    }
  });
});
