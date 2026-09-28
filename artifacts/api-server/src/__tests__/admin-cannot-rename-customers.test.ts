import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
const CHANGE_REQUESTS = readFileSync(join(__dirname, "../profileChangeRequests.ts"), "utf8");

const NAME_FIELDS = ["firstName", "middleName", "lastName"] as const;

const routeBlocks = (() => {
  const out: { method: string; path: string; body: string }[] = [];
  const re = /app\.(get|post|patch|put|delete)\(\s*\n?\s*"([^"]+)"/g;
  let m: RegExpExecArray | null;
  const starts: { method: string; path: string; at: number }[] = [];
  while ((m = re.exec(ROUTES))) {
    starts.push({ method: m[1]!.toUpperCase(), path: m[2]!, at: m.index });
  }
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1]!.at : ROUTES.length;
    out.push({ ...starts[i]!, body: ROUTES.slice(starts[i]!.at, end) });
  }
  return out;
})();

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the route surface", () => {
  it("has routes to check (an empty sweep would pass forever)", () => {
    expect(routeBlocks.length).toBeGreaterThan(100);
  });

  it("exposes only the name routes it should, and each one is accounted for", () => {
    const nameRoutes = routeBlocks.filter(
      (r) => r.path.startsWith("/api/admin") && /name/i.test(r.path),
    );
    expect(nameRoutes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      "GET /api/admin/me/name-change-request",
      "GET /api/admin/name-change-requests",
      "POST /api/admin/me/name-change-request",
      "POST /api/admin/name-change-requests/:id/review",
      "POST /api/admin/users/:userId/wallet-name/refresh",
      "POST /api/admin/users/:userId/wallet-name/push",
      "PATCH /api/admin/users/:id/unlock-name-edit",
    ].sort());
  });

  it("the wallet-name push writes the wallet from the profile, and never the profile itself", () => {
    /*
     * The counterpart to the refresh below: refresh PULLS 9PSB's name in, push writes the name
     * PulsePay already holds OUT to the wallet. It exists because 9PSB do not rename in the sandbox,
     * so the end-to-end result could never be observed before launch, and because a rename approved
     * before the approval path derived the wallet name had no way to reach the wallet at all.
     *
     * The safety property is the same as everywhere else in this file: an admin cannot choose a name.
     * The profile is the INPUT here — read, never written — so this cannot rename anybody.
     */
    const route = routeBlocks.find(
      (r) => r.path === "/api/admin/users/:userId/wallet-name/push",
    )!;
    const code = codeOnly(route.body);

    // Derived from the stored profile by the shared formatter, not supplied by the caller.
    expect(code).toContain("walletAccountName(customer");
    expect(code).not.toMatch(/req\.body/);

    // Writes the wallet and its mirrors only. Never the users table.
    expect(code).not.toMatch(/update\(users\)/);
    expect(code).not.toMatch(/applyNameChangeNow/);
    expect(code).toContain("mirrorWalletName(");

    // And it is audited, so a push is always attributable.
    expect(code).toContain('"WALLET_NAME_PUSH"');
  });

  it("the wallet-name refresh can only echo the provider, never choose a name", () => {
    const route = routeBlocks.find(
      (r) => r.path === "/api/admin/users/:userId/wallet-name/refresh",
    )!;
    const code = codeOnly(route.body);
    expect(code).toContain("live.accountName");
    expect(code).toContain("heldName,");
    expect(code).not.toMatch(/req\.body/);
    for (const field of NAME_FIELDS) {
      expect(code, `wallet-name refresh assigns ${field}`).not.toMatch(new RegExp(`${field}\\s*:`));
    }
  });

  it("that route writes allowNameEdit and nothing else", () => {
    const route = routeBlocks.find((r) => r.path === "/api/admin/users/:id/unlock-name-edit")!;
    const code = codeOnly(route.body);
    expect(code).toContain("allowNameEdit: !!allow");
    for (const field of NAME_FIELDS) {
      expect(code, `unlock-name-edit assigns ${field}`).not.toMatch(
        new RegExp(`${field}\\s*:`),
      );
    }
  });
});

describe("no admin route assigns a customer's name", () => {
  const REVIEW = "/api/admin/profile-change-requests/:id/review";

  const writeTargets = (handler: string): string[] => {
    const code = codeOnly(handler);
    const hits: string[] = [];

    for (const m of code.matchAll(/\.set\(\s*\{/g)) {
      const block = code.slice(m.index!, m.index! + 700);
      for (const f of NAME_FIELDS) {
        if (new RegExp(`\\b${f}\\b\\s*[,:}]`).test(block)) hits.push(`.set({ ${f} })`);
      }
    }

    for (const f of ["first_name", "middle_name", "last_name"]) {
      if (new RegExp(`update\\s+users[\\s\\S]{0,300}?set[\\s\\S]{0,300}?${f}\\s*=`, "i").test(code)) {
        hits.push(`UPDATE users SET ${f}`);
      }
    }

    return hits;
  };

  const PROVISIONING = new Set(["/api/admin/invites/accept"]);

  const STAFF_NAME_PATHS = new Set([
    "/api/admin/name-change-requests/:id/review",
    "/api/admin/me/name-change-request",
  ]);

  const offenders = routeBlocks
    .filter(
      (r) =>
        r.path.startsWith("/api/admin") &&
        r.path !== REVIEW &&
        !PROVISIONING.has(r.path) &&
        !STAFF_NAME_PATHS.has(r.path),
    )
    .flatMap((r) => writeTargets(r.body).map((h) => `${r.method} ${r.path} — ${h}`));

  it("finds none", () => {
    expect(
      offenders,
      `These admin routes assign a name column. An admin's power over a customer's name must ` +
        `be a permission, not a value — a renamed customer is a payer misled at the moment ` +
        `money moves:\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });
});

describe("a staff name change applies what the STAFF MEMBER asked for", () => {
  const review = routeBlocks.find(
    (r) => r.path === "/api/admin/name-change-requests/:id/review",
  )!;
  const request = routeBlocks.find(
    (r) => r.path === "/api/admin/me/name-change-request" && r.method === "POST",
  )!;

  it("both routes exist", () => {
    expect(review).toBeTruthy();
    expect(request).toBeTruthy();
  });

  it("the reviewer cannot substitute a different name", () => {
    const code = codeOnly(review.body);
    expect(code).toContain("request.requestedFullName");
    expect(code).not.toMatch(/req\.body\?\.(fullName|firstName|lastName)/);
  });

  it("a super admin cannot approve their own name change", () => {
    expect(codeOnly(review.body)).toContain("request.userId === getUserId(req)");
    expect(codeOnly(review.body)).toContain("NO_SELF_REVIEW");
  });

  it("the request route writes a name only when the account has never signed in", () => {
    const code = codeOnly(request.body);
    expect(code).toContain("if (!profile.nameLockedAt)");
    const at = code.indexOf("if (!profile.nameLockedAt)");
    expect(code.slice(at, at + 400)).toContain("updateAdminProfile(userId, { fullName");
  });

  it("the request route takes its target from the session, never from a parameter", () => {
    expect(request.path).not.toContain(":");
    expect(codeOnly(request.body)).toContain("const userId = getUserId(req);");
  });
});

describe("accepting an invite cannot rename an account that already exists", () => {
  const accept = routeBlocks.find((r) => r.path === "/api/admin/invites/accept")!;

  it("exists", () => {
    expect(accept).toBeTruthy();
  });

  it("writes a name onto an existing row ONLY when that account has no password", () => {
    const code = codeOnly(accept.body);
    expect(code).toContain("const needsPassword = !existingUser.passwordHash;");
    expect(code).toMatch(
      /\.\.\.\(needsPassword \? \{ passwordHash, firstName: cleanFirst, lastName: cleanLast \} : \{\}\)/,
    );
  });

  it("grants role flags unconditionally, which is the part an invite is for", () => {
    expect(codeOnly(accept.body)).toMatch(/\.set\(\s*\{\s*\.\.\.roleFlags,/);
  });

  it("records the privilege grant either way", () => {
    expect(accept.body).toContain("admin_privilege_bootstrapped");
  });
});

describe("the customer's own edit cannot be aimed at somebody else", () => {
  const profile = routeBlocks.find((r) => r.path === "/api/auth/profile" && r.method === "PATCH")!;

  it("exists", () => {
    expect(profile).toBeTruthy();
  });

  it("takes no id from the path, so there is no other row to aim at", () => {
    expect(profile.path).not.toMatch(/:/);
  });

  it("resolves the target from the session", () => {
    const code = codeOnly(profile.body);
    expect(code).toContain("const userId = getUserId(req);");
    expect(code).toMatch(/\.where\(eq\(users\.id, userId\)\)/);
  });

  it("does not read a target id out of the body either", () => {
    const code = codeOnly(profile.body);
    expect(code).not.toMatch(/req\.body[^\n]*\buserId\b/);
    expect(code).not.toMatch(/const\s*\{[^}]*\buserId\b[^}]*\}\s*=\s*req\.body/);
  });
});

describe("approving a change request applies the customer's values, not the reviewer's", () => {
  const review = routeBlocks.find((r) => r.path === "/api/admin/profile-change-requests/:id/review")!;

  it("exists", () => {
    expect(review).toBeTruthy();
  });

  it("builds the patch from the stored request", () => {
    const code = codeOnly(review.body);
    expect(code).toContain("safeParseChanges(request.changes)");
    expect(code).toContain("approvedPatch(changes)");
  });

  it("never takes a name from the reviewer's request body", () => {
    const code = codeOnly(review.body);
    for (const field of NAME_FIELDS) {
      expect(code, `review reads ${field} from the body`).not.toMatch(
        new RegExp(`req\\.body[^\\n]*${field}`),
      );
    }
  });

  it("approvedPatch reads only the stored `to` values, for fields on the allowlist", () => {
    const fn = CHANGE_REQUESTS.slice(
      CHANGE_REQUESTS.indexOf("export function approvedPatch"),
      CHANGE_REQUESTS.indexOf("\n}", CHANGE_REQUESTS.indexOf("export function approvedPatch")),
    );
    expect(fn).toContain("patch[change.field] = change.to");
    expect(fn).toContain("if (!isRequestableField(change.field)) continue;");
  });
});

describe("so neither name-change path can be taken unilaterally", () => {
  it("the self-serve path waits an hour; the reviewed path waits for 9PSB", () => {
    const profile = routeBlocks.find((r) => r.path === "/api/auth/profile" && r.method === "PATCH")!;
    const review = routeBlocks.find(
      (r) => r.path === "/api/admin/profile-change-requests/:id/review",
    )!;
    expect(codeOnly(profile.body)).toContain("scheduleNamePatch(");
    expect(codeOnly(review.body)).not.toContain("scheduleNamePatch(");
    expect(codeOnly(review.body)).toContain("checkProviderHoldsName(");
  });

  it("there are exactly two writers of a live name column, and both are auditable", () => {
    const schedule = readFileSync(join(__dirname, "../nameChangeSchedule.ts"), "utf8");
    expect(schedule).toContain("export function promoteNamePatch");
    expect(codeOnly(schedule)).toMatch(/firstName: scheduled\.name\.firstName/);

    const apply = readFileSync(join(__dirname, "../nameChangeApply.ts"), "utf8");
    expect(apply).toContain("export function applyNamePatch");
    expect(codeOnly(apply)).toMatch(/firstName: name\.firstName/);
  });
});
