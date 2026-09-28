// Every place a customer's name appears is accounted for, or this test fails.
//
// ## The requirement this exists for
//
// "when we approve, to appear everywhere not just half."
//
// That cannot be checked by reading `applyNameChangeNow` and hoping, because the failure mode is a
// surface nobody remembered. A name change was approved, the name changed in some places, and nobody
// could say which places were left — the only record was a `console.error`.
//
// So the schema is the source of truth. This scans it for every column that holds a person's name and
// fails if one is not classified in `nameSurfaces.ts`. Adding a table with a customer name in it now
// breaks the build until somebody decides what a rename should do to it, which is the only way
// "everywhere" stays true as the product grows.
//
// ## Why not simply update all of them
//
// Because three of the classes must NOT be updated, and the reasons matter:
//
//   - the NUBAN name belongs to 9PSB and is what other banks return on a name enquiry, so ours has to
//     mirror theirs or a sender sees a different name from the app;
//   - the card face is embossed at issue and only a reissue changes it;
//   - a receipt from March has to keep saying what it said in March.
//
// The test therefore checks CLASSIFICATION, not blanket mutation.

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  NAME_SURFACES,
  UPDATED_ON_RENAME,
  describeNameSurfaces,
  summariseNameSurfaces,
  nameSurface,
  surfacesOfClass,
} from "../nameSurfaces";

const REPO = join(__dirname, "..", "..", "..", "..");

/** Column names that hold a person's name. Deliberately generous — a false positive is cheap. */
const NAME_COLUMN = /"((?:[a-z_]*_)?(?:first|middle|last|full|sender|holder|beneficiary|customer|account|recipient_account|name_on)_name|name_on_card)"/;

/** Tables whose names are not a customer's own, so a customer rename cannot affect them. */
const NOT_CUSTOMER_NAMES = new Set([
  // Staff and platform records.
  "admin_invites",
  "admin_profiles",
  "admin_users",
  // Also staff, and created by raw SQL rather than drizzle.
  "staff_accounts",
  "staff_invites",
  // A biller, a bank, a product — not a person.
  "banks",
  "bill_catalogue_items",
  "bill_catalogue_provider_mappings",
  "billers",
]);

function schemaNameColumns(): Array<{ table: string; column: string }> {
  const files = [
    join(REPO, "lib/db/src/schema/schema.ts"),
    join(REPO, "lib/db/src/schema/models/auth.ts"),
  ];

  const found: Array<{ table: string; column: string }> = [];

  for (const file of files) {
    const src = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    let table: string | null = null;

    for (const line of src.split("\n")) {
      const decl = /pgTable\("([a-z_]+)"/.exec(line);
      if (decl) table = decl[1]!;
      if (!table) continue;

      const col = NAME_COLUMN.exec(line);
      // Only a column definition, not a mention in a comment or an index.
      if (col && /^\s*\w+:\s*(text|varchar)\(/.test(line)) {
        found.push({ table, column: col[1]! });
      }
    }
  }

  return found;
}

/** The same column names, as they appear in raw SQL: bare identifiers rather than quoted strings. */
const SQL_NAME_COLUMN =
  /^((?:[a-z_]*_)?(?:first|middle|last|full|sender|holder|beneficiary|customer|account|recipient_account|name_on)_name|name_on_card)$/;

/**
 * Name columns in tables created by raw SQL rather than drizzle.
 *
 * Not every table is in the drizzle schema. `statement_verifications` is created by
 * `migrate_statement_verification.ts` and holds `account_name`, which is served by an UNAUTHENTICATED
 * endpoint to anyone scanning the QR code on a statement — the most publicly visible name in the
 * product. Scanning only the drizzle schema meant the registry could not see it, so "everything is
 * classified" was true of the schema and false of the database.
 */
function sqlMigrationNameColumns(): Array<{ table: string; column: string }> {
  const dir = join(__dirname, "..");
  const found: Array<{ table: string; column: string }> = [];

  for (const file of readdirSync(dir).filter((f) => /^migrate_.*\.ts$/.test(f))) {
    const src = readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n");
    // These files name their table in a `TABLE` const and interpolate it into the DDL.
    const tableConst = /export const TABLE\s*=\s*"([a-z_]+)"/.exec(src)?.[1] ?? null;

    const create = /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+(\$\{TABLE\}|[a-z_]+)\s*\(([\s\S]*?)\n\s*\);/g;
    let block: RegExpExecArray | null;
    while ((block = create.exec(src))) {
      const table = block[1] === "${TABLE}" ? tableConst : block[1]!;
      if (!table) continue;
      for (const line of block[2]!.split("\n")) {
        const col = /^\s*([a-z_]+)\s+(?:text|varchar)\b/.exec(line);
        if (col && SQL_NAME_COLUMN.test(col[1]!)) found.push({ table, column: col[1]! });
      }
    }
  }

  return found;
}

describe("the registry covers every name in the database", () => {
  const columns = [...schemaNameColumns(), ...sqlMigrationNameColumns()];

  it("found name columns to check, so the scan is not silently passing on zero", () => {
    expect(columns.length).toBeGreaterThan(8);
  });

  it("scans tables created by raw SQL too, not only the drizzle schema", () => {
    // If this scan ever silently returns nothing, the most publicly visible name in the product —
    // the one on a statement's verification page — stops being guarded, and the suite still passes.
    expect(sqlMigrationNameColumns().map((c) => `${c.table}.${c.column}`)).toContain(
      "statement_verifications.account_name",
    );
  });

  it("classifies every customer-name column", () => {
    const unclassified = columns
      .filter(({ table }) => !NOT_CUSTOMER_NAMES.has(table))
      .map(({ table, column }) => `${table}.${column}`)
      .filter((id) => !nameSurface(id))
      // De-duplicate: a table may declare the same column shape twice across a union type.
      .filter((id, i, all) => all.indexOf(id) === i);

    expect(
      unclassified,
      `these hold a customer name and nameSurfaces.ts does not say what a rename does to them:\n` +
        unclassified.map((id) => `  - ${id}`).join("\n"),
    ).toEqual([]);
  });

  it("classifies nothing that does not exist", () => {
    // The other direction: a surface left behind after a table was dropped would quietly become a
    // promise about nothing.
    const real = new Set(columns.map(({ table, column }) => `${table}.${column}`));
    /*
     * Two exemptions, both real columns the scan cannot see:
     *   - `all_accounts` is a JSON blob, not a name column.
     *   - `qr_merchants.name` is called `name`, and widening the pattern to bare `name` would match
     *     every biller, bank and product name in the schema.
     */
    const NOT_MATCHED_BY_SCAN = new Set([
      "virtual_accounts.all_accounts",
      "qr_merchants.name",
    ]);
    const stale = NAME_SURFACES.map((s) => s.id).filter(
      (id) => !real.has(id) && !NOT_MATCHED_BY_SCAN.has(id),
    );
    expect(stale, `classified but not in the schema: ${stale.join(", ")}`).toEqual([]);
  });
});

describe("the classes mean what they say", () => {
  it("only `users` is ours to write freely", () => {
    // Including the `pending_*` columns, which hold a self-service rename for its hour and are
    // cleared by the same write that applies it.
    expect(surfacesOfClass("ours").every((s) => s.id.startsWith("users."))).toBe(true);
    expect(surfacesOfClass("ours").map((s) => s.id)).toContain("users.first_name");
    expect(surfacesOfClass("ours").map((s) => s.id)).toContain("users.pending_first_name");
  });

  it("a rename writes only what we own or mirror", () => {
    expect([...UPDATED_ON_RENAME].sort()).toEqual(["ours", "provider"]);
  });

  it("every surface a rename cannot fix explains itself and says what would", () => {
    for (const s of NAME_SURFACES) {
      expect(s.reason.length, `${s.id} needs a reason`).toBeGreaterThan(20);
      if (s.class === "embossed" || s.class === "provider") {
        expect(s.remedy, `${s.id} must say what would change it`).toBeTruthy();
      }
    }
  });

  it("the card face is never claimed as updatable", () => {
    // There is no rename endpoint at the issuer. Reporting otherwise would have the app disagree with
    // the plastic in the customer's hand.
    expect(nameSurface("virtual_cards.name_on_card")!.class).toBe("embossed");
    expect(nameSurface("virtual_cards.name_on_card")!.remedy).toMatch(/reissue/i);
  });

  it("the wallet name is a mirror of the provider, not our own value", () => {
    const wallet = nameSurface("virtual_accounts.account_name")!;
    expect(wallet.class).toBe("provider");
    expect(wallet.reason).toMatch(/9PSB/);
    expect(wallet.reason).toMatch(/name enquiry/i);
  });
});

describe("what the admin is told after approving", () => {
  it("says so plainly when everything PulsePay controls now carries the new name", () => {
    const outcomes = describeNameSurfaces({ users: true, walletMirrored: true, qrMirrored: null });
    expect(outcomes.every((o) => o.carriesNewName)).toBe(true);
    expect(summariseNameSurfaces(outcomes)).toMatch(/every surface PulsePay controls/i);
  });

  it("names the wallet when the bank has not renamed it yet", () => {
    // The case the customer's report came from: approved, and the wallet still shows the old name.
    const outcomes = describeNameSurfaces({ users: true, walletMirrored: false });
    const wallet = outcomes.find((o) => o.id === "virtual_accounts.account_name")!;
    expect(wallet.carriesNewName).toBe(false);
    expect(wallet.remedy).toMatch(/9PSB must amend/i);
    expect(summariseNameSurfaces(outcomes)).toMatch(/still show/i);
    expect(summariseNameSurfaces(outcomes)).toContain("Wallet account name");
  });

  it("says nothing about the wallet for a customer who has no wallet", () => {
    // An outstanding item pointing at nothing is how a report stops being read.
    const outcomes = describeNameSurfaces({ users: true, walletMirrored: null });
    expect(outcomes.some((o) => o.id === "virtual_accounts.account_name")).toBe(false);
    expect(outcomes.some((o) => o.id === "virtual_accounts.all_accounts")).toBe(false);
    expect(summariseNameSurfaces(outcomes)).toMatch(/every surface PulsePay controls/i);
  });

  it("counts the other customers whose beneficiary list was rewritten", () => {
    // The surface the customer's complaint was really about: other people still seeing the old name.
    const outcomes = describeNameSurfaces({
      users: true,
      walletMirrored: true,
      beneficiariesMirrored: 4,
    });
    const saved = outcomes.find((o) => o.id === "saved_beneficiaries.account_name")!;
    expect(saved.carriesNewName).toBe(true);
  });

  it("treats zero rewritten rows as success, not as a failure", () => {
    // Zero means every stored copy already carried the new name. Nothing to do.
    const outcomes = describeNameSurfaces({
      users: true,
      walletMirrored: true,
      beneficiariesMirrored: 0,
    });
    expect(outcomes.find((o) => o.id === "saved_beneficiaries.account_name")!.carriesNewName).toBe(true);
  });

  it("reports a failed beneficiary rewrite, which zero must not be mistaken for", () => {
    const outcomes = describeNameSurfaces({
      users: true,
      walletMirrored: true,
      beneficiariesMirrored: false,
    });
    const saved = outcomes.find((o) => o.id === "saved_beneficiaries.account_name")!;
    expect(saved.carriesNewName).toBe(false);
    expect(saved.remedy).toMatch(/next time they send/i);
  });

  it("says nothing about beneficiaries when nobody has this customer saved", () => {
    const outcomes = describeNameSurfaces({
      users: true,
      walletMirrored: true,
      beneficiariesMirrored: null,
    });
    expect(outcomes.some((o) => o.id === "saved_beneficiaries.account_name")).toBe(false);
  });

  it("never reports the publicly verifiable statement name as outstanding", () => {
    // Served unauthenticated to whoever scans a statement's QR code. Each download mints a fresh
    // reference with the name at that moment, so old rows are correct and must not be rewritten.
    expect(nameSurface("statement_verifications.account_name")!.class).toBe("historical");
    const outcomes = describeNameSurfaces({ users: true, walletMirrored: false, hasCard: true });
    expect(outcomes.some((o) => o.id === "statement_verifications.account_name")).toBe(false);
  });

  it("names the card, but only for a customer who has one", () => {
    const withCard = describeNameSurfaces({ users: true, walletMirrored: true, hasCard: true });
    expect(withCard.some((o) => o.id === "virtual_cards.name_on_card")).toBe(true);

    const without = describeNameSurfaces({ users: true, walletMirrored: true, hasCard: false });
    expect(without.some((o) => o.id === "virtual_cards.name_on_card")).toBe(false);
  });

  it("says nothing about QR settlement for a customer with no QR merchant", () => {
    // Absent is not the same as failed. Listing it would bury the items that need action.
    const none = describeNameSurfaces({ users: true, walletMirrored: true, qrMirrored: null });
    expect(none.some((o) => o.id === "qr_merchants.account_name")).toBe(false);

    const failed = describeNameSurfaces({ users: true, walletMirrored: true, qrMirrored: false });
    expect(failed.find((o) => o.id === "qr_merchants.account_name")!.carriesNewName).toBe(false);
  });

  it("never lists a historical record as outstanding work", () => {
    // A March receipt keeping March's name is correct, not a task.
    const outcomes = describeNameSurfaces({ users: true, walletMirrored: false, hasCard: true });
    for (const o of outcomes) {
      expect(nameSurface(o.id)!.class, `${o.id} should not be reported`).not.toBe("historical");
    }
  });
});

describe("the approval path reports it instead of logging it", () => {
  const routes = readFileSync(
    join(__dirname, "..", "routes", "routes.ts"),
    "utf8",
  ).replace(/\r\n/g, "\n");

  const handler = (() => {
    // Anchored on the route itself rather than on a string inside it. It used to key off
    // PROFILE_CHANGE_PROVIDER_OVERRIDE, which vanished with the override mechanism and took this whole
    // suite down with it — a slice should not depend on a detail the feature might legitimately remove.
    const at = routes.indexOf('"/api/admin/profile-change-requests/:id/review"');
    expect(at, "the review route should exist").toBeGreaterThan(-1);
    // To the end of the review handler, so the response body is inside the slice.
    const end = routes.indexOf('internalError(res, e, "Review failed")', at);
    expect(end, "the review handler should end with its error branch").toBeGreaterThan(at);
    return routes.slice(at, end);
  })();

  it("returns the surfaces to the admin", () => {
    expect(handler).toContain("nameSurfaces");
    expect(handler).toContain("summariseNameSurfaces");
    expect(handler).toContain("outstanding");
  });

  it("takes them from the apply result rather than rebuilding them at the route", () => {
    // One source of truth. A second opinion assembled here would drift from what actually happened.
    expect(handler).toContain("applyResult.surfaces");
  });
});

describe("the apply path writes the wallet and the QR settlement name together", () => {
  const apply = readFileSync(join(__dirname, "..", "nameChangeApply.ts"), "utf8");

  it("rewrites the beneficiary lists of everyone who pays this customer", () => {
    expect(apply).toContain("mirrorBeneficiaryName");
    expect(apply).toContain("savedBeneficiaries");
  });

  it("scopes the beneficiary rewrite to the wallet's own bank", () => {
    // A ten-digit NUBAN is not unique across banks; an unscoped update would rename a stranger's
    // beneficiary at another bank.
    expect(apply).toContain("bankCode: walletBankCode");
  });

  it("mirrors the QR settlement account name, which was drifting", () => {
    // Same 9PSB wallet as `virtual_accounts`, so the same name — and nothing was updating it.
    expect(apply).toContain("mirrorQrSettlementName");
    expect(apply).toContain("qrMerchants");
  });

  it("leaves the QR registration name alone", () => {
    // That one is what 9PSB recorded at registration; the schema says keep it so a mismatch is visible.
    expect(apply).not.toMatch(/set\(\{[^}]*\bname:\s/);
  });

  it("only mirrors when the provider has actually renamed", () => {
    expect(apply).toContain("if (input.providerHeldName && input.accountNumber)");
  });

  it("reports the card rather than pretending to change it", () => {
    expect(apply).toContain("virtual_cards.name_on_card");
    expect(apply).not.toContain("update(virtualCards)");
  });
});
