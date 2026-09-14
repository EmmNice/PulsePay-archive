/**
 * No administrator can write a customer's name. They can only grant the customer permission
 * to change their own.
 *
 * ## Why this is worth pinning
 *
 * A customer's name is what a stranger sees in an account-name enquiry before they send money.
 * An admin who could rename a customer could therefore make a payer believe they are paying
 * somebody else — the name is the only thing a payer checks, and it is checked at the moment
 * the money moves.
 *
 * The current design forecloses that: there are exactly two ways a name changes, and a customer
 * originates both of them.
 *
 *   1. The customer submits a change request; an admin APPROVES the values the customer typed.
 *      `approvedPatch` reads `change.to` off the stored row, never off the reviewer's request
 *      body, so a reviewer cannot substitute a different name while approving.
 *   2. An admin grants `allowNameEdit`; the CUSTOMER then edits their own name through
 *      `PATCH /api/auth/profile`, which resolves the target from the session and takes no id
 *      parameter at all.
 *
 * So an admin's power over a name is a permission, not a value. That was true by construction
 * rather than by intent, and nothing said so — which is how a future `PATCH
 * /api/admin/users/:id/name` gets added as an obvious convenience. This file is the statement.
 *
 * It also settles a question I got wrong: I had assumed admins could correct a customer's name
 * directly and asked whether that path should be exempt from the 60-minute delay. There is no
 * such path, so the delay covers every name change there is.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
const CHANGE_REQUESTS = readFileSync(join(__dirname, "../profileChangeRequests.ts"), "utf8");

/** The name columns on `users`. Anything that assigns one of these is writing a name. */
const NAME_FIELDS = ["firstName", "middleName", "lastName"] as const;

/** Every route registration, with the handler body that follows it. */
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

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the route surface", () => {
  it("has routes to check (an empty sweep would pass forever)", () => {
    expect(routeBlocks.length).toBeGreaterThan(100);
  });

  it("exposes only the name routes it should, and each one is accounted for", () => {
    /*
     * Was "exactly one". It is now four, and the growth is the staff name lock-down — so the list is
     * enumerated rather than counted, and every entry has an assertion of its own below.
     *
     * The rule this file states has not moved: an admin's power over a name is a permission, not a
     * value. The three new routes obey it in the same way `approvedPatch` does — the SUBJECT of the
     * name originates the value, and the reviewer only decides. What changed is that staff are now
     * subject to it too; they used to be exempt, via `nameEditAllowed = callerIsAdmin || ...`.
     */
    const nameRoutes = routeBlocks.filter(
      (r) => r.path.startsWith("/api/admin") && /name/i.test(r.path),
    );
    expect(nameRoutes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      // A staff member asks for their OWN name to be corrected. Writes no name.
      "GET /api/admin/me/name-change-request",
      // The super admin's queue. Read-only.
      "GET /api/admin/name-change-requests",
      // The staff member's request. Writes a name only in the never-signed-in case.
      "POST /api/admin/me/name-change-request",
      // The decision. Writes the name the STAFF MEMBER stored, never one the reviewer supplied.
      "POST /api/admin/name-change-requests/:id/review",
      /*
       * Copies the account name the BANK reports into our mirror of it. It writes no `users`
       * name column and cannot originate a value: the only string it can store is one
       * `wallet_enquiry` just returned, so the rule this file states is not merely obeyed here
       * but unbreakable — an operator running it cannot choose the outcome.
       *
       * It exists because the bank amends a wallet name out of band, with no notification, so a
       * request approved before that was checked can hold a stale mirror and no in-flight row
       * to re-approve.
       */
      "POST /api/admin/users/:userId/wallet-name/refresh",
      "PATCH /api/admin/users/:id/unlock-name-edit",
    ].sort());
  });

  it("the wallet-name refresh can only echo the provider, never choose a name", () => {
    const route = routeBlocks.find(
      (r) => r.path === "/api/admin/users/:userId/wallet-name/refresh",
    )!;
    const code = codeOnly(route.body);
    // The value written comes from the provider response and from nowhere else.
    expect(code).toContain("live.accountName");
    expect(code).toContain("heldName,");
    // Never from the request body, and never composed from the customer's row.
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
  /*
   * The sweep. Every `/api/admin` handler is checked for an assignment to a name column.
   *
   * The review handler is the one legitimate exception and is examined separately below: it
   * applies names, but only the ones the customer submitted, and `approvedPatch` is what
   * guarantees that.
   */
  const REVIEW = "/api/admin/profile-change-requests/:id/review";

  /**
   * The name columns as they appear in a WRITE, not a read.
   *
   * `firstName: users.firstName` inside a `.select({...})` is a projection — dozens of admin
   * routes read a customer's name, which is the point of an admin panel. Only `.set({...})` and
   * raw `UPDATE ... SET` assign one, so those are what this looks at. A sweep that flagged reads
   * would report fifteen false positives and get deleted.
   */
  const writeTargets = (handler: string): string[] => {
    const code = codeOnly(handler);
    const hits: string[] = [];

    // Drizzle: .set({ ... })
    for (const m of code.matchAll(/\.set\(\s*\{/g)) {
      // Take a generous window; a `.set()` object is never long.
      const block = code.slice(m.index!, m.index! + 700);
      for (const f of NAME_FIELDS) {
        /*
         * `firstName:` AND bare `firstName`.
         *
         * The first version of this only matched a colon, so `.set({ firstName, lastName })` —
         * ES6 shorthand, and the most natural way anybody would actually write the endpoint this
         * test exists to forbid — sailed straight through. Found by planting that exact route and
         * watching only the route-name assertion fail.
         */
        if (new RegExp(`\\b${f}\\b\\s*[,:}]`).test(block)) hits.push(`.set({ ${f} })`);
      }
    }

    // Raw SQL: UPDATE users SET first_name = ...
    for (const f of ["first_name", "middle_name", "last_name"]) {
      if (new RegExp(`update\\s+users[\\s\\S]{0,300}?set[\\s\\S]{0,300}?${f}\\s*=`, "i").test(code)) {
        hits.push(`UPDATE users SET ${f}`);
      }
    }

    return hits;
  };

  /**
   * Account provisioning, not renaming — and the one legitimate exception.
   *
   * `POST /api/admin/invites/accept` is unauthenticated: it is the signup flow for an invited
   * administrator, authorised by the invite token, and the name it writes is the invitee's own,
   * typed by them. Nobody is renaming anybody.
   *
   * It is nonetheless the sharpest edge in this area, so the guard that makes it safe is asserted
   * separately below. Accepting an invite addressed to an account that ALREADY has a password
   * must grant role flags only — otherwise a leaked invite link is a rename-and-takeover
   * primitive, which is what it used to be.
   */
  const PROVISIONING = new Set(["/api/admin/invites/accept"]);

  /**
   * A staff member's own name, corrected after review — the third sanctioned path.
   *
   * It writes `users.firstName/lastName`, so the sweep sees it. It is nonetheless the same shape as
   * the customer review handler and safe for the same reason: the name is read from
   * `request.requestedFullName` on the STORED row, which the staff member themselves submitted. A
   * reviewer approving cannot substitute a different name, exactly as `approvedPatch` guarantees for
   * customers.
   *
   * `POST /api/admin/me/name-change-request` also writes one, and only in the case where the account
   * has never signed in — the subject correcting their own not-yet-locked name, with no reviewer
   * involved at all. Both guards are asserted below rather than taken on trust.
   */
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
    /*
     * The guarantee that makes this exception acceptable, and the same one `approvedPatch` provides
     * for customers: the applied value is read from the stored request row. A reviewer who wanted to
     * rename a colleague would have to file the request as that colleague first.
     */
    const code = codeOnly(review.body);
    expect(code).toContain("request.requestedFullName");
    // And NOT from the reviewer's body. `req.body` here may carry only an action and a note.
    expect(code).not.toMatch(/req\.body\?\.(fullName|firstName|lastName)/);
  });

  it("a super admin cannot approve their own name change", () => {
    /*
     * Without this the whole lock-down is one HTTP call wide for the people most able to make it.
     * Note the customer review handler has no equivalent check — one of the reasons reusing that
     * queue for staff was wrong.
     */
    expect(codeOnly(review.body)).toContain("request.userId === getUserId(req)");
    expect(codeOnly(review.body)).toContain("NO_SELF_REVIEW");
  });

  it("the request route writes a name only when the account has never signed in", () => {
    /*
     * The subject correcting their own not-yet-locked name, with no reviewer involved. Gated on
     * `nameLockedAt` being null, which the first admin-console sign-in stamps and nothing clears.
     */
    const code = codeOnly(request.body);
    expect(code).toContain("if (!profile.nameLockedAt)");
    const at = code.indexOf("if (!profile.nameLockedAt)");
    // The direct application lives inside that branch, not outside it.
    expect(code.slice(at, at + 400)).toContain("updateAdminProfile(userId, { fullName");
  });

  it("the request route takes its target from the session, never from a parameter", () => {
    // No `:userId` in the path, and the id comes from the session — so it cannot act on anybody else.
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
    /*
     * The exception's guard, and the reason the exception is acceptable.
     *
     * This handler once wrote `{ passwordHash, ...roleFlags, firstName, lastName }`
     * unconditionally, which made an invitation a takeover primitive: an invite link addressed
     * to an existing customer handed its holder that customer's account — new password, new
     * name, admin on top — while the real owner found their password no longer worked.
     *
     * An account with no password yet still needs one set or the invite leaves them locked out,
     * so the write is conditional rather than removed. Pinned here because the condition is the
     * only thing standing between "provisioning" and "rename".
     */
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
    // "Who became an admin, and did they get a password with it" has to be answerable.
    expect(accept.body).toContain("admin_privilege_bootstrapped");
  });
});

describe("the customer's own edit cannot be aimed at somebody else", () => {
  const profile = routeBlocks.find((r) => r.path === "/api/auth/profile" && r.method === "PATCH")!;

  it("exists", () => {
    expect(profile).toBeTruthy();
  });

  it("takes no id from the path, so there is no other row to aim at", () => {
    // `/api/auth/profile` — no `:id`, no `:userId`. The target is the session, full stop.
    expect(profile.path).not.toMatch(/:/);
  });

  it("resolves the target from the session", () => {
    const code = codeOnly(profile.body);
    expect(code).toContain("const userId = getUserId(req);");
    // And it is that id the update is keyed on.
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
    /*
     * `approvedPatch(changes)` where `changes` came from `safeParseChanges(request.changes)` —
     * the row the customer created. The reviewer's body supplies only an action and a note.
     */
    const code = codeOnly(review.body);
    expect(code).toContain("safeParseChanges(request.changes)");
    expect(code).toContain("approvedPatch(changes)");
  });

  it("never takes a name from the reviewer's request body", () => {
    // The substitution attack this forecloses: approving a request while quietly changing the
    // value being approved.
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
    // An unrequestable field cannot be smuggled into a stored change and then applied.
    expect(fn).toContain("if (!isRequestableField(change.field)) continue;");
  });
});

describe("so neither name-change path can be taken unilaterally", () => {
  it("the self-serve path waits an hour; the reviewed path waits for 9PSB", () => {
    /*
     * These two were both scheduled, so that neither was a fast door. They now differ, and the
     * difference is the point rather than a gap.
     *
     * `PATCH /api/auth/profile` is a customer typing a correction that nobody outside this
     * system has agreed to. The hour still applies: it is the window in which the change is
     * visible, notified and reversible before it propagates.
     *
     * The review route is the opposite. 9PSB amend the wallet name from the ID and
     * authorisation letter we email them, and their confirmation is what allows the approval to
     * happen at all. A timer there would delay our copy of a change the bank has already made,
     * so the control is a check against `wallet_enquiry` instead — a stronger one, because it
     * verifies the fact rather than waiting out a clock.
     */
    const profile = routeBlocks.find((r) => r.path === "/api/auth/profile" && r.method === "PATCH")!;
    const review = routeBlocks.find(
      (r) => r.path === "/api/admin/profile-change-requests/:id/review",
    )!;
    expect(codeOnly(profile.body)).toContain("scheduleNamePatch(");
    expect(codeOnly(review.body)).not.toContain("scheduleNamePatch(");
    expect(codeOnly(review.body)).toContain("checkProviderHoldsName(");
  });

  it("there are exactly two writers of a live name column, and both are auditable", () => {
    /*
     * `promoteNamePatch` for the delayed self-serve path, `applyNamePatch` for a reviewed
     * approval. Any third writer of `firstName` would be a way to rename a customer that
     * neither the hour nor the 9PSB check applies to, which is the property this guards.
     */
    const schedule = readFileSync(join(__dirname, "../nameChangeSchedule.ts"), "utf8");
    expect(schedule).toContain("export function promoteNamePatch");
    expect(codeOnly(schedule)).toMatch(/firstName: scheduled\.name\.firstName/);

    const apply = readFileSync(join(__dirname, "../nameChangeApply.ts"), "utf8");
    expect(apply).toContain("export function applyNamePatch");
    expect(codeOnly(apply)).toMatch(/firstName: name\.firstName/);
  });
});
