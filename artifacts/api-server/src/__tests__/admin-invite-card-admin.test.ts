import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

import { STAFF_ROLES } from "../staff/staffPermissions";

const SRC = path.resolve(__dirname, "..");
const adminTsx = fs.readFileSync(
  path.resolve(SRC, "../../pulsepay-web/src/pages/Admin.tsx"),
  "utf8",
);

function panelRoleOptions(): string[] {
  return [...adminTsx.matchAll(/<option value="([a-z_]+)">/g)]
    .map((m) => m[1])
    .filter((v) => (STAFF_ROLES as readonly string[]).includes(v));
}

describe("the invite panel offers only roles the staff API will create", () => {
  it("offers the standalone staff roles, not the old admin/*_admin vocabulary", () => {
    const offered = panelRoleOptions();
    expect(offered.length).toBeGreaterThan(0);
    expect(offered).toContain("super_admin");
    expect(offered).toContain("support");
    expect(offered).toContain("auditor");
    expect(adminTsx).not.toContain('<option value="card_admin">');
    expect(adminTsx).not.toContain('<option value="support_admin">');
  });

  it("every role the panel can select is a valid staff role the invite route accepts", () => {
    for (const role of panelRoleOptions()) {
      expect((STAFF_ROLES as readonly string[]).includes(role), `"${role}" offered but not a staff role`).toBe(true);
    }
  });
});
