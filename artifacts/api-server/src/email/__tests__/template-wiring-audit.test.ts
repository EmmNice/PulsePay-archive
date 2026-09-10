/**
 * Every email template is either sent by something, or listed here with a reason.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * At the point this was written, `src/email.ts` exported thirty-odd templates and
 * ELEVEN of them had never been invoked. `cardFundedEmailHtml`, `cardSpendEmailHtml`,
 * `debitAlertEmailHtml`, `creditAlertEmailHtml` and `kycDocReceivedEmailHtml` were all
 * imported at the top of routes.ts — which is why no linter complained about an unused
 * export — and then never called. Someone wrote a KYC acknowledgement, wired the import,
 * and the customer never received it.
 *
 * That failure is invisible in every other way. The template compiles, its import
 * resolves, TypeScript is satisfied, no test fails, and the only symptom is a customer who
 * is not told something. It cannot be caught by review either, because the reviewer of the
 * PR that adds a template sees a template being added.
 *
 * So this is a source-level audit, in the same spirit as
 * pulsepay-web/src/__tests__/admin-wiring-audit.test.ts: the check is not "does this work"
 * but "did anybody remember to connect it". A template may be deliberately unwired — some
 * genuinely are — but that has to be a decision someone wrote down, not an oversight.
 *
 * ── HOW TO MAKE THIS TEST PASS ───────────────────────────────────────────────
 *
 *  1. Call the template from wherever the event happens (the usual answer), or
 *  2. Add it to UNWIRED below with a reason a stranger would accept.
 *
 * Deleting the entry when you wire it up is not optional: the staleness check at the
 * bottom fails on an entry that no longer describes reality, which is what stops this list
 * from silently becoming a list of everything.
 */

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

const SRC = join(import.meta.dirname, "../..");
/** The module that DEFINES the templates. A call here is a definition, not a use. */
const DEFINITIONS = join(SRC, "email.ts");

/**
 * Templates that intentionally have no sender, and why.
 *
 * Each reason has to say what would have to become true for it to be wired, so that a
 * reader can tell "not yet" from "never".
 */
const UNWIRED: Record<string, string> = {
  /*
   * Both are the failure halves of the 9PSB identity check, and the route they belong to
   * does not currently distinguish a failed BVN or NIN lookup from any other rejection —
   * it answers the customer synchronously with the provider's reason. Emailing a second
   * copy of a message they are looking at is noise; these become useful when identity
   * verification moves to the asynchronous webhook path, where there is no screen to
   * answer to. Kept rather than deleted because the copy is right and the trigger is what
   * is missing.
   */
  bvnFailedEmailHtml: "no async failure path yet — the route answers the customer directly",
  ninFailedEmailHtml: "no async failure path yet — the route answers the customer directly",
  /*
   * ── THE TWO OPERATIONAL ALERTS, DELIBERATELY UNWIRED ─────────────────────────
   *
   * Both mailed STAFF, and both are now `security_events` rows the admin panel reads instead.
   *
   * The reason is quota arithmetic, not taste. PulsePay sends on a 100-a-day Resend plan, and machine
   * alerts consumed 80% of a day's allowance — at which point the next password reset, OTP or debit
   * alert a CUSTOMER needs simply does not send. The worst offender was the stuck-transfer escalation
   * (not a template, sent inline): a five-minute cron with no dedupe re-reported one pending transfer
   * 32 times and counting. A customer has no channel other than email; an operator has a console.
   *
   * Kept rather than deleted, and this is the judgement worth recording: the COPY in both is correct
   * and hard-won, and email is the right channel for these the moment PulsePay is on a plan where
   * staff alerts cannot crowd out customer mail. Deleting them would mean rewriting them then.
   * `SECURITY_ALERT_EMAIL_MIN_SEVERITY` already exists as the switch for the security-event family.
   */
  lowFloatAlertEmailHtml:
    "staff alert moved to the admin panel — see provider_float_low; email crowded out customer mail on a 100/day quota",
  reconciliationAlertEmailHtml:
    "staff alert moved to the admin panel — see reconciliation_mismatch; the full report is at GET /api/admin/reconciliation",
  /*
   * Superseded in place. `POST /api/transactions/statement` sends
   * `statementDeliveryEmailHtml`, which is the version that carries the PDF as an
   * attachment; this one renders the transactions inline in the body. Keeping both is
   * deliberate — statement-api-contract.test.ts asserts which of the two is used, because
   * emailing a customer's full transaction history as inline HTML is a disclosure decision
   * and not a formatting one.
   */
  accountStatementEmailHtml: "superseded by statementDeliveryEmailHtml; pinned by statement-api-contract.test.ts",
  /*
   * Every outflow PulsePay performs already has a specific, better template — transfers,
   * bills, airtime, data, electricity, cable, card funding — and a generic debit alert
   * alongside one of those tells the customer twice about one transaction.
   *
   * The one genuine candidate is the recurring card maintenance fee, which has no email at
   * all. It is unwired because cards/feeWaterfall.ts may take that fee from the CARD
   * balance, the wallet, or both, and a debit alert naming a wallet balance that was not the
   * source is worse than silence: it says money left an account it did not leave. Wiring it
   * needs the waterfall to report its source split per charge.
   *
   * Listed here rather than being laundered into "wired" by a wrapper nothing calls — which
   * is what an earlier draft of this change did, and which the reachability check below now
   * catches.
   */
  debitAlertEmailHtml: "every outflow has a specific template; the maintenance fee needs feeWaterfall's source split first",
};

/**
 * Modules whose whole job is to render a template and queue it.
 *
 * Checked separately because they are the loophole in the audit above. A template called
 * ONLY from a helper that nothing calls counts as invoked, so adding a wrapper is enough to
 * make an orphaned template look wired without a single customer ever receiving it — which
 * an earlier draft of this change did by accident, with a `emailWalletDebit` that no caller
 * ever reached.
 */
const SENDER_MODULES = ["cards/emails.ts", "email/walletAlerts.ts"];

/** Every `export function xxxEmailHtml` in email.ts. */
function declaredTemplates(): string[] {
  const source = readFileSync(DEFINITIONS, "utf8");
  const names = new Set<string>();
  for (const match of source.matchAll(/export function (\w*EmailHtml)\s*\(/g)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

/** Every .ts file under src/, excluding tests and the definition module itself. */
function callSiteFiles(dir = SRC, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
      callSiteFiles(full, acc);
      continue;
    }
    if (!entry.endsWith(".ts") || entry.endsWith(".d.ts")) continue;
    if (full === DEFINITIONS) continue;
    acc.push(full);
  }
  return acc;
}

/**
 * Which templates are actually invoked, anywhere outside email.ts.
 *
 * Matches `name(`, so a bare re-export or a type reference does not count as a use. An
 * IMPORT does not count either, which is the entire point — every one of the eleven
 * unwired templates was imported.
 */
function invokedTemplates(): Set<string> {
  const declared = declaredTemplates();
  const invoked = new Set<string>();
  for (const file of callSiteFiles()) {
    const source = readFileSync(file, "utf8");
    for (const name of declared) {
      // Skip the import statement itself before looking for a call.
      const withoutImports = source.replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, "");
      if (new RegExp(`\\b${name}\\s*\\(`).test(withoutImports)) invoked.add(name);
    }
  }
  return invoked;
}

describe("every email template has a sender", () => {
  const declared = declaredTemplates();
  const invoked = invokedTemplates();

  it("finds the templates and the call sites, so a broken audit cannot pass vacuously", () => {
    /*
     * The guard on the guard. If the regex or the directory walk broke, `declared` or
     * `invoked` would be empty and every assertion below would pass by having nothing to
     * check — a green test that verifies nothing, which is worse than no test.
     */
    expect(declared.length).toBeGreaterThan(20);
    expect(invoked.size).toBeGreaterThan(15);
  });

  it("has no template that nothing sends", () => {
    const orphans = declared.filter((name) => !invoked.has(name) && !(name in UNWIRED));
    expect(
      orphans,
      `These templates are never invoked and are not listed as deliberately unwired:\n` +
        orphans.map((n) => `  · ${n}`).join("\n") +
        `\n\nEither call it where the event happens, or add it to UNWIRED with a reason. ` +
        `An import is not a call — every one of the eleven templates this audit was written ` +
        `for was imported and never invoked.`,
    ).toEqual([]);
  });

  it("has no stale entry in the deliberately-unwired list", () => {
    /*
     * The half that keeps the list honest. Without it, wiring a template up leaves its
     * excuse behind, and the list drifts into a record of what used to be true — at which
     * point it stops being read and the audit stops meaning anything.
     */
    const nowWired = Object.keys(UNWIRED).filter((name) => invoked.has(name));
    expect(
      nowWired,
      `These are listed as deliberately unwired but ARE now invoked. Delete their entries ` +
        `from UNWIRED:\n${nowWired.map((n) => `  · ${n}`).join("\n")}`,
    ).toEqual([]);
  });

  it("lists no template that does not exist", () => {
    const ghosts = Object.keys(UNWIRED).filter((name) => !declared.includes(name));
    expect(ghosts, `UNWIRED names templates that no longer exist: ${ghosts.join(", ")}`).toEqual([]);
  });

  it("gives a real reason for each unwired template", () => {
    for (const [name, reason] of Object.entries(UNWIRED)) {
      // Long enough to say what would have to change. "TODO" is not a reason.
      expect(reason.length, `${name} needs a substantive reason`).toBeGreaterThan(25);
      expect(reason.toLowerCase()).not.toMatch(/^(todo|wip|later|n\/a)/);
    }
  });
});

describe("every sender helper is actually reached", () => {
  /*
   * Closes the loophole in the audit above: a template invoked only from an unused wrapper
   * would otherwise pass as wired while no customer ever receives it.
   */
  for (const relative of SENDER_MODULES) {
    const file = join(SRC, relative);

    it(`${relative} has no exported sender that nothing calls`, () => {
      const source = readFileSync(file, "utf8");
      const exported = [...source.matchAll(/export async function (\w+)\s*\(/g)].map((m) => m[1]);
      expect(exported.length, `no exported senders found in ${relative} — the regex may be stale`).toBeGreaterThan(0);

      const others = callSiteFiles().filter((f) => f !== file);
      const unreached = exported.filter((name) => {
        return !others.some((f) => {
          const body = readFileSync(f, "utf8").replace(
            /^import[\s\S]*?from\s+["'][^"']+["'];?$/gm,
            "",
          );
          return new RegExp(`\\b${name}\\s*\\(`).test(body);
        });
      });

      expect(
        unreached,
        `These senders in ${relative} are never called, so the templates they render are ` +
          `not actually sent:\n${unreached.map((n) => `  · ${n}`).join("\n")}\n\n` +
          `Call them where the event happens, or delete them and list the template in UNWIRED.`,
      ).toEqual([]);
    });
  }
});

describe("the brief's mandatory triggers are wired", () => {
  /*
   * Named individually rather than counted, because "how many templates are wired" is not
   * the question anybody asks during an incident. The question is "does a customer get
   * told when X happens", and each of these is one X that was silent.
   */
  const invoked = invokedTemplates();

  const REQUIRED: Array<[string, string]> = [
    ["kycDocReceivedEmailHtml", "KYC submitted — we're reviewing your details"],
    ["kycApprovedEmailHtml", "KYC approved"],
    ["kycRejectedEmailHtml", "KYC rejected"],
    ["cardCreatedEmailHtml", "virtual card ready"],
    ["cardCreationFailedEmailHtml", "card creation failed, wallet refunded"],
    ["cardFrozenEmailHtml", "card auto-frozen to prevent billing fees"],
    ["cardUnfrozenEmailHtml", "card reactivated"],
    ["cardDeclineFeeEmailHtml", "billing decline and pass-through fee"],
    ["cardSpendEmailHtml", "card subscription / merchant charge"],
    ["cardFundedEmailHtml", "card funded"],
    ["transferSentEmailHtml", "transfer out"],
    ["transferReceivedEmailHtml", "internal transfer in"],
    ["bankTransferEmailHtml", "external bank transfer out"],
    ["depositReceivedEmailHtml", "inbound bank credit"],
    ["billPaidEmailHtml", "bill payments — airtime, data, electricity, cable TV, card funding"],
  ];

  for (const [template, event] of REQUIRED) {
    it(`sends something when: ${event}`, () => {
      expect(invoked.has(template), `${template} is not invoked anywhere`).toBe(true);
    });
  }
});
