/**
 * A customer-facing claim has to be something this codebase actually does.
 *
 * ## What was wrong
 *
 * The marketing surface drifted away from the product. Every screen a customer uses once
 * they are signed in had been gone over carefully — `kyc/identity.tsx` says "encrypted in
 * transit and handled only for verifying your identity", `add-money.tsx` deliberately
 * refuses to state a delivery time it cannot keep — but the landing page, the two auth
 * pages and the privacy policy had not, and they were making claims nothing supported:
 *
 *   - **"PCI-DSS Compliant"** on the sign-in panel, and **"Card Masking (PCI DSS)"** on the
 *     landing page. PulsePay has never been assessed: there is no AOC, no SAQ and no QSA
 *     attestation anywhere in this repo, and the only PCI-named endpoint
 *     (`/api/admin/cards/pci-status`) is an unbuilt stub recorded as such in
 *     `admin-wiring-audit.test.ts`. This is the one claim on an auth page that a customer
 *     cannot check and a regulator can.
 *   - **"Your full card number is never stored or displayed anywhere."** Both halves were
 *     false. `virtual_cards.full_card_number_encrypted` is a real written column, and
 *     `POST /api/cards/:cardId/reveal` decrypts and displays the PAN behind a PIN step-up.
 *     What is true — the PAN is encrypted and the CVV is destroyed rather than retained
 *     (`migrate_card_pci.ts`) — is a better sentence anyway.
 *   - **"All data — in transit and at rest — is fully encrypted."** `piiCrypto.ts` is the
 *     only AES implementation in the codebase and it covers BVN/NIN, date of birth, face
 *     templates and card PANs. Balances, ledger rows, transactions, names and addresses
 *     are plaintext in Postgres. There is no pgcrypto, no column TDE and no KMS for the
 *     database.
 *   - **"encrypted end to end"** on the security page. End-to-end encryption means the
 *     server cannot read it, and our server decrypts all of it — that is what
 *     `decryptPii` is for.
 *   - **"Every transaction requires PIN verification and optional 2FA."** The PIN half is
 *     true and well defended (`pinGate.ts`, held in place by
 *     `transaction-pin-is-mandatory.test.ts`). The 2FA half is not: every 2FA artefact in
 *     the codebase is admin-only. No customer can enable a second factor.
 *   - **"Trusted by thousands of Nigerians"** / **"Join thousands who trust PulsePay"**. No
 *     such number was ever counted, and at the time this was written six wallets held test
 *     credit and no real customer money had ever moved.
 *   - **"Vault Savings — Earn competitive returns on your savings"** on the signup panel,
 *     while `Terms.tsx` says "No Interest or Financial Returns: Funds held on PulsePay or
 *     locked inside the PulsePay Vault do not accumulate interest, yields, or financial
 *     profit." The signup page promised the thing the Terms of Service disclaim.
 *   - **"Send money to any bank, zero fees"**, while an external transfer charges
 *     `outbound_fee_flat_rate` — ₦50 by default. Same defect as the fee row that once read
 *     "Free" while ₦50 was taken.
 *   - **"No monthly fees"**, while a USD card charges `DEFAULT_CARD_MAINTENANCE_FEE_USD`
 *     ($2) every month. Card creation discloses it correctly on both platforms; only the
 *     landing page said otherwise.
 *   - **"Row Level Security (RLS)"** in the privacy policy — a named database control that
 *     is not implemented. Isolation is enforced in application code and proven by
 *     `cross-user-isolation.db.test.ts` and `idor-ownership-audit.test.ts`, which is what
 *     the policy now describes.
 *
 * ## Two claims that were questioned and are KEPT — do not add rules for these
 *
 * Both were raised during this pass and confirmed by the owner on 2026-09-22. They are
 * recorded here so the next person does not "fix" them back:
 *
 *   - **"24/7 support"** (`Home.tsx` stats bar and "Always on"; mobile
 *     `app/support/index.tsx`). No support hours or SLA exist in code, which looks like a
 *     gap, but the cover is intentional and is the ASSISTANT: a person resolves a case
 *     during working hours and outside them the assistant answers immediately, with
 *     `wantsHuman` handing over in place when somebody is available. Nobody is left with
 *     nothing at 3am, so the claim holds. It depends on the assistant being reachable —
 *     see the note at the live-chat button.
 *   - **"Powered by a licensed financial institution"** / "Licensed financial institution".
 *     True: customer balances are held with a licensed Payment Service Bank and PulsePay
 *     runs on its rails. Keep the wording generic — `no-vendor-names-in-ui.test.ts` forbids
 *     naming the institution in rendered copy, so the phrasing is the claim's final form,
 *     not a placeholder waiting for a real name.
 *
 * ## Why a denylist rather than pinned copy
 *
 * Marketing copy is the owner's to reword, and a test that pins exact sentences would fail
 * on every legitimate edit and teach everyone to delete assertions. So this bans the
 * specific FALSE formulations and leaves the wording free. "256-bit encryption" is not
 * banned — it is true, and `AddFunds.tsx` has a string pinned by another test. What is
 * banned is claiming it covers everything.
 *
 * ## Comments are exempt, deliberately
 *
 * `renderedText` strips comments before matching, same as `no-vendor-names-in-ui.test.ts`.
 * Several of the strings banned here are quoted in comments at the sites they were removed
 * from, because the record of what a screen used to claim is why the current wording is
 * careful. Per the repo note that source-scanning tests must strip comments or a docblock
 * explaining a rule registers as a violation of it — this file would otherwise fail on
 * its own docblock.
 *
 * ## Each rule proves it bites
 *
 * Every entry carries the `wasRemoved` string it was written to catch, and the first test
 * asserts the pattern matches it. A rule that no longer matches the copy it was built for
 * is a rule that silently stopped working — which is how `/<PinKeypad/` came to be
 * satisfied by `<PinKeypadXX`.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const WEB_SRC = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");

const TREES = [
  { app: "web", root: WEB_SRC },
  { app: "mobile", root: join(MOBILE, "app") },
  { app: "mobile", root: join(MOBILE, "components") },
];

interface Rule {
  /** What the claim was, in one line. */
  claim: string;
  pattern: RegExp;
  /** Why it is not true, and what to say instead. */
  why: string;
  /** The exact copy this rule was written to catch. Asserted to still match. */
  wasRemoved: string;
}

const RULES: Rule[] = [
  {
    claim: "a PCI DSS certification",
    pattern: /PCI[\s\u2011-]?DSS|PCI\s*[-\u2013\u2014]?\s*compliant/i,
    why: "PulsePay holds no PCI assessment — no AOC, SAQ or QSA attestation exists. Describe the handling instead: the PAN is encrypted and no CVV is retained.",
    wasRemoved: "PCI-DSS Compliant",
  },
  {
    claim: "that no card number is stored or shown",
    pattern: /card number is never (?:stored|displayed)|never stored or displayed/i,
    why: "The PAN is stored in full_card_number_encrypted and is displayed by the PIN-gated reveal route. Say that it is encrypted and that the CVV is not kept.",
    wasRemoved: "Your full card number is never stored or displayed anywhere.",
  },
  {
    claim: "that everything is encrypted at rest",
    pattern: /all data[^.]{0,60}(?:at rest|fully encrypted)|(?:at rest|in transit)[^.]{0,40}fully encrypted/i,
    why: "piiCrypto.ts covers identity details and card PANs only. Balances, transactions and names are plaintext in Postgres. Name what is encrypted.",
    wasRemoved: "All data — in transit and at rest — is fully encrypted.",
  },
  {
    claim: "end-to-end encryption",
    pattern: /encrypted end[\s-]to[\s-]end|end[\s-]to[\s-]end encrypt/i,
    why: "End-to-end means the server cannot read it, and ours decrypts all of it — see decryptPii. Say 'encrypted before it is stored' and 'TLS in transit'.",
    wasRemoved: "Your data and sensitive details are encrypted end to end, to the same standard banks use.",
  },
  {
    claim: "two-factor authentication for customers",
    pattern: /optional 2FA|optional two[\s-]factor/i,
    why: "Every 2FA artefact in the codebase is admin-only. No customer can enable a second factor. Biometrics and passkeys substitute for the PIN rather than adding to it.",
    wasRemoved: "Every transaction requires PIN verification and optional 2FA.",
  },
  {
    claim: "a customer headcount nobody counted",
    pattern: /trusted by (?:thousands|millions|hundreds|[\d,]+)|join (?:thousands|millions|hundreds)|(?:thousands|millions) of (?:Nigerians|customers|users|people)/i,
    why: "No such figure was ever measured. Describe what the product does instead of how many people supposedly use it.",
    wasRemoved: "Trusted by thousands of Nigerians for instant transfers, bill payments, and smart savings.",
  },
  {
    claim: "a financial return on the Vault",
    pattern: /competitive returns?|earns?\s+(?:\w+\s+){0,3}(?:interest|returns?|yields?)|vault savings/i,
    why: "Terms.tsx disclaims this outright: funds in the Vault 'do not accumulate interest, yields, or financial profit'. The Vault is a lock, not a savings product.",
    wasRemoved: "Vault Savings",
  },
  {
    claim: "free transfers to any bank",
    pattern: /zero fees|no fees to any|free (?:transfers? )?to any bank/i,
    why: "Only PulsePay-to-PulsePay is free. An external transfer charges outbound_fee_flat_rate, ₦50 by default. Say which is which.",
    wasRemoved: "Send money to any bank, zero fees",
  },
  {
    claim: "no monthly fees",
    pattern: /no monthly fees?|zero monthly fees?/i,
    why: "A USD card charges DEFAULT_CARD_MAINTENANCE_FEE_USD ($2) monthly. The wallet has no maintenance fee — say that, and leave the card fee to the card.",
    wasRemoved: "No monthly fees. No minimum balance. Sign up in 60 seconds.",
  },
  {
    claim: "database row level security",
    pattern: /row[\s-]level security/i,
    why: "No RLS policy exists anywhere — no CREATE POLICY, no ENABLE ROW LEVEL SECURITY. Isolation is enforced in application code and proven by cross-user-isolation.db.test.ts.",
    wasRemoved: "Our backend infrastructure utilizes strict server-side authentication and Row Level Security (RLS) to ensure your wallet data is restricted solely to you.",
  },
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      sourceFiles(full, out);
      continue;
    }
    if (!/\.tsx?$/.test(entry.name)) continue;
    if (/\.test\.tsx?$/.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

/**
 * The parts of a file a customer could conceivably read. Comments, imports and
 * URL/route literals are removed; JSX text and string literals are what remain.
 * Same shape as `no-vendor-names-in-ui.test.ts` — see the note on comments above.
 */
function renderedText(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, " ")
    .replace(/["'`](?:https?:)?\/[^"'`\n]*["'`]/g, '""');
}

describe("every rule still matches the copy it was written to catch", () => {
  it.each(RULES)("$claim", ({ pattern, wasRemoved }) => {
    // A fresh RegExp each time: `pattern` carries no /g, but this is also the
    // assertion that the literal is what the rule targets rather than a near miss.
    expect(wasRemoved).toMatch(pattern);
  });
});

describe.each(TREES)("$app: $root", ({ root }) => {
  const files = sourceFiles(root);

  it("has files to check (a silently empty sweep would pass forever)", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(RULES)("claims no $claim in rendered copy", ({ pattern, why }) => {
    const offenders: string[] = [];

    for (const file of files) {
      const text = renderedText(file);
      for (const line of text.split("\n")) {
        if (pattern.test(line)) {
          offenders.push(`${file.replace(root, "")}: ${line.trim().slice(0, 160)}`);
        }
      }
    }

    expect(offenders, `${why}\n\n${offenders.join("\n")}`).toEqual([]);
  });
});
