/**
 * Assertions that cannot be made until an external dependency is resolved.
 *
 * These are written out in full, and type-checked, so that unblocking one is a
 * matter of deleting a wrapper rather than reconstructing the intent months
 * later. They are registered as skipped AND reported in a summary at the end of
 * the run, so what is not being verified is visible rather than absent.
 *
 * Blocker ids match docs/payment-collection/EXTERNAL-DEPENDENCIES.md.
 *
 * NOTHING HERE FAKES A PROVIDER RESPONSE. There is no fixture standing in for a
 * Flutterwave payload, because a fixture we invented would prove only that we
 * can parse our own invention.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "./support/database.js";
import {
  BLOCKER_IDS,
  blockedRegistry,
  blockedSummary,
  blockedTest,
} from "./support/blocked.js";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await database?.close();
});

describe("provider capability configuration", () => {
  blockedTest(
    "FLW-METHODS",
    "enables exactly the payment methods Flutterwave has confirmed for this account",
    async () => {
      // Unblock: obtain the enabled-methods list in writing, load it into
      // provider_capabilities, then assert the loaded set matches.
      const rows = await database.query<{ payment_method_code: string; enabled: boolean }>(
        `SELECT payment_method_code, enabled FROM collect.provider_capabilities
          WHERE provider = 'flutterwave' AND environment = 'sandbox' AND currency = 'NGN'`,
      );
      expect(rows.length).toBeGreaterThan(0);
      // The confirmed list goes here. Until it exists, seeding a capability
      // would be inventing provider behaviour.
    },
  );

  blockedTest(
    "FLW-MERCHANT-STRUCTURE",
    "provisions a merchant using the subaccount structure Flutterwave confirms",
    async () => {
      // Unblock: get a written answer on whether the platform model uses
      // collection subaccounts (RS_…), payout subaccounts (PSA…), or both, then
      // set COLLECT_FLW_MERCHANT_STRUCTURE and implement that one strategy.
      //
      // The schema already represents all three, so this test asserts the
      // configured structure round-trips — it does not need a migration.
      const businessId = await seedBusiness(database);
      await database.query(
        `INSERT INTO collect.provider_accounts
           (public_id, business_id, environment, provider, structure, currency,
            capability_snapshot, status)
         VALUES ('pac_x', $1, 'sandbox', 'flutterwave', 'payout_subaccount_wallet',
                 'NGN', '{}'::jsonb, 'active')`,
        [businessId],
      );
      const rows = await database.query<{ structure: string }>(
        `SELECT structure FROM collect.provider_accounts WHERE public_id = 'pac_x'`,
      );
      expect(rows[0]!.structure).toBe("payout_subaccount_wallet");
    },
  );
});

describe("live provider round-trips", () => {
  blockedTest(
    "FLW-CRED",
    "creates a virtual account against the provider sandbox and stores its real details",
    async () => {
      // Unblock: dashboard → Settings → API Keys, then set COLLECT_FLW_SECRET_KEY
      // and COLLECT_FLW_SECRET_HASH for the sandbox deployment.
      expect.fail("Requires Flutterwave sandbox credentials.");
    },
  );

  blockedTest(
    "FLW-CRED",
    "verifies a collection against the provider before crediting anything",
    async () => {
      // The five gates in MONEY-FLOW.md §3 end with a server-to-server verify
      // call. That call is the authority for value, so this cannot be exercised
      // without real credentials, and must never be exercised against a fixture
      // pretending to be one.
      expect.fail("Requires Flutterwave sandbox credentials.");
    },
  );

  blockedTest(
    "FLW-WEBHOOK-SIG",
    "authenticates a real inbound webhook delivery",
    async () => {
      // The v4 documentation contradicts itself: its prose describes
      // HMAC-SHA256 over the raw body in a `flutterwave-signature` header, while
      // its own framework examples compare the header to the raw secret for
      // equality. Both cannot be right, so the scheme is config-selected and
      // must be confirmed empirically against a real delivery.
      expect.fail("Requires a confirmed signature scheme and a real delivery.");
    },
  );

  blockedTest(
    "FLW-EGRESS-IP",
    "submits a payout that actually leaves our network",
    async () => {
      // Unblock: provision static egress (Railway static IP, NAT gateway, or a
      // fixed-IP proxy), whitelist it on the Flutterwave account, then set
      // COLLECT_FLW_EGRESS_MODE.
      //
      // Until then a payout is persisted in `blocked_infrastructure` with a named
      // reason — visible and resumable, never dropped and never falsely paid.
      // That behaviour IS tested, in schema-constraints.test.ts.
      expect.fail("Requires a whitelisted static egress IP.");
    },
  );

  blockedTest(
    "FLW-SETTLEMENT-APPROVAL",
    "reads a real settlement and reconciles it against local transactions",
    async () => {
      // Flutterwave settles only live/production transactions, so this leg
      // cannot be exercised in sandbox at all. A sandbox simulator drives the
      // pending→available transition instead, and it is structurally unable to
      // run in production.
      expect.fail("Settlement data exists only in live mode.");
    },
  );

  blockedTest(
    "FLW-VA-SPLIT",
    "confirms whether a virtual-account inflow can be split to a collection subaccount",
    async () => {
      /*
       * The blocker that decides whether `collection_subaccount_split` is viable at
       * all for bank-transfer collections.
       *
       * Flutterwave documents split payments as a parameter on a CHARGE. It does not
       * document them on `POST /v3/virtual-account-numbers`. So for the structure
       * where merchant funds never touch a PulsePay balance, we cannot currently
       * express the split on the one collection method the product is built around.
       *
       * The adapter refuses rather than guessing, and the reason is that guessing
       * fails silently: an undocumented `subaccounts` parameter would most likely be
       * ignored by the provider, every inflow would land in PulsePay's own balance,
       * and our records would show each merchant as settled. That is an unfunded
       * liability that grows with volume and is invisible until a merchant asks for
       * money we do not have. A refusal is loud on day one.
       *
       * Unblock: ask Flutterwave whether a split can be attached to a virtual account
       * (at creation, or on the resulting charge), then either enable it here or
       * eliminate `collection_subaccount_split` from the candidate set.
       */
      expect.fail("Split is documented on charges only, not on virtual-account creation.");
    },
  );

  blockedTest(
    "FLW-LIMITS-FEES",
    "confirms the exact fee and VAT applied to a collection and a payout",
    async () => {
      // Needed before any net figure is reported to a merchant. The normaliser
      // currently refuses to derive a net amount it was not given, which is correct
      // but means settlement reporting stays incomplete until this is answered.
      expect.fail("Fee schedule for our account is unconfirmed.");
    },
  );
});


/*
 * The one ACTIVE test in this file.
 *
 * It exists because Vitest skips a file whose every test is skipped, hooks
 * included — so a summary printed from `afterAll` disappeared exactly when it
 * mattered. Keeping one real assertion here means the run always reports what is
 * not being verified, and that the count is deliberate rather than drifting
 * unnoticed as blockers are resolved.
 */
describe("blocked-test reporting", () => {
  it("reports every blocked dependency, so nothing is silently unverified", () => {
    const entries = blockedRegistry();
    expect(entries.length).toBeGreaterThan(0);

    // Every blocked test must name a blocker that actually exists in the
    // dependency register. A typo would hide a test behind an id nobody tracks.
    const known = new Set<string>(BLOCKER_IDS);
    for (const entry of entries) {
      expect(known.has(entry.blocker), `unknown blocker id: ${entry.blocker}`).toBe(true);
      expect(entry.description.length).toBeGreaterThan(10);
    }

    // Surfaced in the run output rather than buried in a skip count.
    console.warn(blockedSummary());
  });

  it("documents unblock steps for every blocker id", () => {
    /*
     * The other half of the contract.
     *
     * `blockedTest` makes a deferred test visible in the run output. That is only
     * useful if the id leads somewhere: an operator seeing `FLW-VA-SPLIT` needs to
     * find what question to ask and who to ask it of. A blocker id with no section in
     * the dependency register is a test that has been parked, not deferred, and the
     * difference is whether anyone can act on it.
     *
     * This is the check that would have caught `FLW-VA-SPLIT` existing in code for a
     * whole phase before it reached the document.
     */
    const register = readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../../../docs/payment-collection/EXTERNAL-DEPENDENCIES.md",
      ),
      "utf8",
    );
    const undocumented = BLOCKER_IDS.filter((id) => !register.includes(id));
    expect(undocumented, "blocker ids with no section in EXTERNAL-DEPENDENCIES.md").toEqual([]);
  });
});
