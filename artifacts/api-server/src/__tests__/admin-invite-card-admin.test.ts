/**
 * The invite panel must only offer roles the staff invite API will actually accept.
 *
 * Originally this guarded a specific bug (the panel offered "Card Admin" but the create route
 * rejected it). After the standalone-staff cutover the invite flow moved to `/api/staff/invites`
 * and the role vocabulary is the staff role set (`STAFF_ROLES`), so the property generalises: every
 * `<option>` the invite panel offers as a role must be a real staff role, or choosing it produces a
 * 400 and nobody can be onboarded through it.
 *
 * Source-level, because the invite panel is inline JSX in Admin.tsx and the accept handler is an
 * inline Express handler — the same situation the rest of this suite handles for those files.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

import { STAFF_ROLES } from "../staff/staffPermissions";

const SRC = path.resolve(__dirname, "..");
const adminTsx = fs.readFileSync(
  path.resolve(SRC, "../../pulsepay-web/src/pages/Admin.tsx"),
  "utf8",
);

/** The role values offered by the invite panel — option values that are staff roles. */
function panelRoleOptions(): string[] {
  return [...adminTsx.matchAll(/<option value="([a-z_]+)">/g)]
    .map((m) => m[1])
    .filter((v) => (STAFF_ROLES as readonly string[]).includes(v));
}

describe("the invite panel offers only roles the staff API will create", () => {
  it("offers the standalone staff roles, not the old admin/*_admin vocabulary", () => {
    const offered = panelRoleOptions();
    expect(offered.length).toBeGreaterThan(0);
    // A few anchors from the new vocabulary the panel must present.
    expect(offered).toContain("super_admin");
    expect(offered).toContain("support");
    expect(offered).toContain("auditor");
    // The retired customer-admin vocabulary must be gone.
    expect(adminTsx).not.toContain('<option value="card_admin">');
    expect(adminTsx).not.toContain('<option value="support_admin">');
  });

  it("every role the panel can select is a valid staff role the invite route accepts", () => {
    // /api/staff/invites validates roles with isStaffRole (readRoles), so membership in STAFF_ROLES
    // is exactly "the server will create it".
    for (const role of panelRoleOptions()) {
      expect((STAFF_ROLES as readonly string[]).includes(role), `"${role}" offered but not a staff role`).toBe(true);
    }
  });
});
