/**
 * No third-party provider is named in anything a customer reads.
 *
 * ## What was wrong
 *
 * The customer's relationship is with PulsePay. Screens nonetheless named the
 * companies behind it — "Banking services provided by 9 Payment Service Bank" in
 * the account footer, "Secured by Flutterwave" under the card form, "USD cards are
 * powered by <a card vendor>" on the card pricing note, and "9 Payment Service Bank" as the
 * hardcoded fallback wherever a bank name had not loaded yet. None of it is
 * actionable for the customer, and it advertises vendors we may replace.
 *
 * Generic, role-based wording replaces it: "a licensed financial institution", "our
 * licensed banking partner", "Partner Bank" as a fallback label.
 *
 * ## What this test deliberately allows
 *
 *   - COMMENTS. The real provider names are engineering facts and the comments must
 *     keep stating them — a comment saying "9PSB's name enquiry requires the bank
 *     code" is the reason a piece of code exists. Genericising those would destroy
 *     the only record of why the code is shaped the way it is.
 *   - Identifiers and API paths: `cardIssuerStatus`, `/api/flutterwave/initialize`.
 *     Renaming those would be a migration, not a copy change, and the customer
 *     never sees them.
 *   - Test files and `docs/`, for the same reason as comments.
 *   - The ADMIN-ONLY screens, listed in `ADMIN_ONLY_FILES` below. See the note there.
 *
 * A REAL bank name returned by the provider for a real account is also allowed and
 * expected: that is the customer's own bank, it appears on their statement, and it
 * is rendered as given. Only the hardcoded fallbacks changed.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

const WEB_SRC = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");

const TREES = [
  { app: "web", root: WEB_SRC },
  { app: "mobile", root: join(MOBILE, "app") },
  { app: "mobile", root: join(MOBILE, "components") },
];

/*
 * `VTpass` and `Swerv` join the list as they are contracted. The rule is about the customer's
 * relationship, not about any one vendor: a customer buying airtime is buying it from PulsePay,
 * and which of three providers actually vended it is our operational detail. Naming it on screen
 * also hands the customer somebody else to blame and somebody else to chase.
 */
/*
 * "Allawee" stays on this list even though that vendor was removed from the codebase entirely
 * on 2026-09-07, and it is the one entry that is deliberately about a provider PulsePay no
 * longer uses.
 *
 * This is a DENYLIST, so an entry is a prohibition rather than a mention: it costs nothing to
 * keep and it catches a stray reintroduction — a hardcoded string in a support macro, a pricing
 * note copied from an old design file. A retired vendor's name reaching a customer's screen is
 * worse than a current one's, not better, because nobody at PulsePay would recognise it as wrong.
 */
/*
 * `SureGifts` and its variants join the list as the gift-card fulfilment house.
 *
 * Three spellings rather than one, because this vendor's name is the kind that gets typed rather than
 * copied: `SureGifts` is the branding, `Suregifts` is how it appears in their own API docs, and
 * `suregifts.com` would arrive attached to a product image or a redemption link. The domain is the
 * one most likely to slip in by accident — a catalogue that renders the provider's own artwork URLs
 * would put the vendor on screen without anybody writing the name.
 *
 * The word-boundary match makes the first two redundant with each other in practice (the sweep is
 * case-insensitive), and they are both listed anyway: this is a denylist, an entry is a prohibition
 * rather than an observation, and it costs nothing to be explicit about what is banned.
 */
const VENDORS = [
  "9PSB",
  "9 Payment Service Bank",
  "Allawee",
  "Flutterwave",
  "VTpass",
  "Swerv",
  "SureGifts",
  "Suregifts",
  "suregifts.com",
];

/**
 * Round two: not naming the vendor is not enough.
 *
 * The first pass replaced "9PSB" with "our licensed banking partner", which is
 * still a third party standing between us and the customer — and it read that way
 * on screen: "Submit to our banking partner", "Our banking partner is reviewing
 * your documents", "Our banking partner still needs: …". A customer filling in a
 * KYC form is dealing with PulsePay, and every one of those sentences told them
 * their documents and their wait belong to somebody else.
 *
 * So the euphemisms are banned too. Copy speaks in the first person: "We're
 * reviewing your documents", "Submit for verification", "We still need: …".
 *
 * Also banned: internal build-state jargon ("Sandbox:") in customer prose. A
 * customer should never read our deployment vocabulary.
 *
 * Comments are exempt for the same reason they are exempt from VENDORS — the
 * engineering fact that a specific partner imposes a specific limit is why the
 * code exists, and `renderedText` strips comments before matching.
 *
 * The one intentional exception is the Terms page, which is where a disclosure
 * about licensed partner institutions belongs, and Services.tsx's one-line
 * regulatory footer. Both are excluded by path below.
 */
const THIRD_PARTY_EUPHEMISMS = [
  "banking partner",
  "partner bank",
  "our provider",
  "our partner",
  "third party",
  "third-party",
  "Sandbox:",
];

/**
 * Disclosure belongs here, so these files are exempt from the phrase sweep.
 *
 * `brand.ts` joins the list for the receipt footer's closing sentence, "Powered by licensed banking
 * partners." That is a DISCLOSURE — an imprint stating who holds the licence — and not the thing this
 * sweep exists to stop.
 *
 * The distinction is the whole point of the rule, so it is worth stating precisely. What was banned
 * was handing the customer off inside their own transaction: "Submit to our banking partner", "Our
 * banking partner is reviewing your documents", "Our banking partner still needs: …". Each of those
 * tells somebody dealing with PulsePay that their documents and their wait belong to a stranger.
 *
 * A line at the foot of a receipt saying who is licensed does the opposite: it is the same class of
 * statement as the regulatory footer already exempted on `Services.tsx`, and on a receipt it is the
 * honest correction to a line that used to claim PulsePay makes the customer's "banking" fast.
 *
 * Exempting a whole file is broader than exempting a sentence, so the narrowing lives in
 * "the receipt imprint discloses without handing the customer off" below: it asserts the footer keeps
 * the imprint FORM and carries none of the handoff constructions.
 */
const DISCLOSURE_FILES = ["Terms.tsx", "Privacy.tsx", "Services.tsx", "brand.ts"];

/**
 * Screens only an administrator can reach, where naming the provider is REQUIRED.
 *
 * This rule protects customers from being shown vendors they have no relationship with
 * and that we may replace. An administrator is the opposite case: they correspond with
 * 9PSB directly, and a panel that said "our licensed banking partner" while they were
 * generating a credential to send to 9PSB would be actively misleading. The
 * `9PSB Integration` panel exists precisely to produce artefacts for that provider, so
 * it has to name them.
 *
 * Kept as an explicit file list rather than a directory or a filename pattern, so that
 * adding a screen to it is a visible decision in a diff and not something a new file
 * inherits by being called `Admin*`. The test below checks each entry really is
 * unreachable from the customer app, so this cannot quietly become a hole.
 */
const ADMIN_ONLY_FILES = [
  "pages/Admin.tsx",
  /*
   * The forensic transaction trace. It names the provider in rendered copy for one specific reason:
   * when an electricity vend has no meter token, the operator's next action depends on WHICH provider
   * served it — 9PSB's status endpoint returns no token at all, so a token can only ever arrive on
   * their meterToken webhook and a requery will not recover it. "Ask our banking partner to resend it"
   * is not an instruction anybody can act on.
   */
  "components/admin/TransactionTrace.tsx",
  /*
   * The case-scoped Support console. It names 9PSB only on the admin investigation field that
   * identifies the exact correlation submitted on that rail; genericising that label would make
   * a legacy PP-XFER fallback look provider-minted. The customer ticket projection is separate,
   * and the import-graph assertions below keep this component out of the customer bundle.
   */
  "components/admin/SupportCenter.tsx",
  /*
   * The bill catalogue. Mapping a package to a provider is the screen's entire purpose, so the
   * provider is the SUBJECT of the interface rather than an implementation detail leaking into it.
   *
   * An operator picking where a bouquet vends from has to see `psb` and `vtpass` — those are the
   * values the mapping stores and the names in the logs they will read when a vend fails. Rendering
   * "our billing partner" in that dropdown would leave them choosing between two indistinguishable
   * options, which is worse than naming them: it would make a misconfiguration impossible to see and
   * impossible to correct.
   *
   * The customer side of this same feature names no provider at all — `billCatalogue/wire.ts` leaves
   * the provider vend code out of the customer response deliberately, and the test below proves this
   * file is unreachable from the customer app.
   */
  "components/admin/billCatalogue/BillCatalogue.tsx",
  /*
   * Inbound funding reconciliation. The screen's whole content is a comparison between what 9PSB's
   * ledger says and what ours does, so the provider is the SUBJECT again rather than a detail leaking
   * through.
   *
   * "Our banking partner reports a credit we cannot account for" would leave an operator unable to act:
   * their next step is to open 9PSB's own portal, look up the account and the session reference, and
   * reconcile against it. The panel also prints the reference and the ledger marker we searched for
   * (`psb_ref:<ref>`), which are 9PSB's identifier and our internal one — genericising the sentence
   * around two provider-specific identifiers would be pure ceremony.
   */
  "components/admin/InboundFundingReconciliation.tsx",
];

function isAdminOnly(file: string): boolean {
  // Separators normalised so the comparison holds on Windows as well as POSIX.
  const normalised = file.split(sep).join("/");
  return ADMIN_ONLY_FILES.some((rel) => normalised.endsWith(`/${rel}`));
}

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
 * The parts of a file a customer could conceivably read.
 *
 * Comments go first, then imports, then anything that is plainly a URL or an API
 * route rather than prose. What is left is JSX text, string literals and template
 * literals — the places rendered copy actually lives.
 */
function renderedText(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, " ")
    // Route and URL literals: `"/api/flutterwave/initialize"`, `https://…`.
    .replace(/["'`](?:https?:)?\/[^"'`\n]*["'`]/g, '""');
}

describe.each(TREES)("$app: $root", ({ root }) => {
  const files = sourceFiles(root);

  it("has files to check (a silently empty sweep would pass forever)", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(VENDORS)("names no provider called %s in rendered copy", (vendor) => {
    // Word-bounded so a vendor name inside an identifier (`flw_ref`, `psbBaseUrl`) and
    // identifiers are not mistaken for customer-facing prose.
    const pattern = new RegExp(`\\b${vendor.replace(/\s+/g, "\\s+")}\\b`, "i");
    const offenders = files
      .filter((f) => !isAdminOnly(f))
      .filter((f) => pattern.test(renderedText(f)));
    expect(offenders.map((f) => f.slice(f.indexOf("artifacts")))).toEqual([]);
  });

  it.each(THIRD_PARTY_EUPHEMISMS)(
    "does not hand the customer off to a %s in rendered copy",
    (phrase) => {
      const pattern = new RegExp(phrase.replace(/\s+/g, "\\s+"), "i");
      const offenders = files
        .filter((f) => !DISCLOSURE_FILES.some((d) => f.endsWith(d)))
        .filter((f) => pattern.test(renderedText(f)));
      expect(offenders.map((f) => f.slice(f.indexOf("artifacts")))).toEqual([]);
    },
  );
});

describe("the receipt imprint discloses without handing the customer off", () => {
  /*
   * The narrowing that keeps `brand.ts`'s exemption honest.
   *
   * Exempting the file is broader than exempting the sentence, so these assertions do the work the
   * phrase sweep would otherwise do there: the footer may say who holds the licence, and may not
   * start telling the customer their transaction belongs to somebody else.
   */
  const brand = readFileSync(join(WEB_SRC, "lib", "brand.ts"), "utf8");
  const note = /RECEIPT_PLATFORM_NOTE\s*=\s*\n?\s*"([^"]+)"/.exec(brand)?.[1] ?? "";

  it("finds the constant, so this is not a vacuous sweep", () => {
    expect(note.length).toBeGreaterThan(40);
  });

  it("states who is licensed, in the imprint form", () => {
    // "Powered by X" attributes the licence. "Submit to X" delegates the customer.
    expect(note).toMatch(/powered by/i);
  });

  it("speaks as PulsePay about the work PulsePay does", () => {
    expect(note).toMatch(/\bwe build\b/i);
  });

  it("carries no handoff construction", () => {
    /*
     * The actual defect this sweep was written for, quoted from the copy it replaced: sentences that
     * put the customer's documents, wait or decision in a third party's hands.
     */
    for (const handoff of [
      "our banking partner",
      "your banking partner",
      "submit to",
      "is reviewing",
      "still needs",
      "on behalf of",
    ]) {
      expect(note.toLowerCase(), handoff).not.toContain(handoff);
    }
  });

  it("names no provider and no insurance scheme", () => {
    // The two claims that are not ours to make, and the receipt is where they would be relied on.
    for (const forbidden of [...VENDORS, "NDIC"]) {
      expect(note, forbidden).not.toMatch(new RegExp(`\\b${forbidden}\\b`, "i"));
    }
  });
});

describe("customer-facing KYC copy speaks as PulsePay", () => {
  /*
   * The positive half of the phrase sweep. Deleting a sentence satisfies "no
   * euphemism" just as well as rewriting it, and these sentences carry the
   * meaning the customer needs: who is holding their documents (us), that the
   * documents are protected, and what to press.
   */
  const cases: Array<[string, string[]]> = [
    [
      join(WEB_SRC, "features", "kyc", "Tier2Wizard.tsx"),
      ["We still need:", "We accept a NIN", "Submit for verification", "encrypted in"],
    ],
    [
      join(MOBILE, "app", "kyc", "identity.tsx"),
      ["We still need:", "We accept a NIN", "Submit for verification", "encrypted in"],
    ],
    [join(WEB_SRC, "pages", "KYC.tsx"), ["We're finishing your BVN check", "We're reviewing your documents"]],
  ];

  it.each(cases)("%s", (file, phrases) => {
    const source = readFileSync(file, "utf8");
    for (const phrase of phrases) expect(source).toContain(phrase);
  });
});

describe("the admin-only exemption cannot leak to customers", () => {
  /*
   * The exemption is only defensible while those files are genuinely unreachable from
   * the customer bundle. `Admin.tsx` is lazy-loaded from `AdminApp.tsx`, a separate
   * entry point built and deployed on its own — that separation is what this asserts.
   * If a customer route ever imported an exempted screen, the vendor names inside it
   * would become customer-facing copy and this rule would have been silently reversed.
   */
  it("no exempted screen is imported by the customer app", () => {
    const customerApp = readFileSync(join(WEB_SRC, "CustomerApp.tsx"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const rel of ADMIN_ONLY_FILES) {
      const moduleName = rel.replace(/^pages\//, "").replace(/\.tsx?$/, "");
      expect(
        customerApp,
        `${rel} is exempted from the vendor-name rule but the customer app imports it`,
      ).not.toMatch(new RegExp(`import\\(["'][^"']*${moduleName}["']\\)`));
      expect(customerApp).not.toMatch(new RegExp(`from\\s+["'][^"']*pages/${moduleName}["']`));
    }
  });

  it("every importer of an exempted file is itself admin-only", () => {
    /*
     * The check above only inspects CustomerApp.tsx directly, which was sufficient while every
     * exemption was a top-level page lazy-loaded from one of the two entry points. It is NOT sufficient
     * for a component: a component is imported by other modules, and one of those could be reachable
     * from the customer bundle without CustomerApp.tsx ever naming it.
     *
     * So this walks the whole web source and asserts that everything importing an exempted file is
     * itself admin-only. That is what actually holds the property "these vendor names never reach a
     * customer", and it is the property the exemption depends on — an exemption whose guard does not
     * cover the thing being exempted is decoration.
     */
    const files = sourceFiles(WEB_SRC);
    expect(files.length).toBeGreaterThan(10);

    const isAdminReachableOnly = (file: string): boolean => {
      const p = file.split(sep).join("/");
      return (
        isAdminOnly(file) ||
        p.includes("/components/admin/") ||
        /\/(Admin[A-Za-z]*|admin)\.(tsx?|ts)$/.test(p) ||
        p.endsWith("/AdminApp.tsx")
      );
    };

    for (const rel of ADMIN_ONLY_FILES) {
      const base = rel.split("/").pop()!.replace(/\.tsx?$/, "");
      const offenders: string[] = [];
      for (const file of files) {
        if (file.split(sep).join("/").endsWith(`/${rel}`)) continue; // itself
        const src = readFileSync(file, "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, " ")
          .replace(/(^|[^:])\/\/.*$/gm, "$1");
        // Any static or dynamic import whose specifier ends in this module's name.
        const imports =
          new RegExp(`from\\s+["'][^"']*/${base}["']`).test(src) ||
          new RegExp(`import\\(["'][^"']*/${base}["']\\)`).test(src);
        if (imports && !isAdminReachableOnly(file)) offenders.push(file);
      }
      expect(
        offenders,
        `${rel} names a vendor in rendered copy but is imported by non-admin file(s): ${offenders.join(", ")}`,
      ).toEqual([]);
    }
  });

  it("every exempted file exists, so a stale entry cannot widen the sweep's blind spot", () => {
    for (const rel of ADMIN_ONLY_FILES) {
      expect(() => readFileSync(join(WEB_SRC, rel), "utf8")).not.toThrow();
    }
  });
});

describe("the replacements are actually in place", () => {
  /*
   * Asserted individually because "no vendor name" is satisfiable by deleting the
   * sentence altogether, and each of these sentences is load-bearing: the footer
   * carries the licensing statement, the card form carries the security statement,
   * and the account rows need SOME bank label when the provider record has not
   * arrived.
   */
  it("the account footer still states that a licensed institution holds the money", () => {
    const services = readFileSync(join(WEB_SRC, "pages", "Services.tsx"), "utf8");
    expect(services).toContain("PulsePay · Powered by a licensed financial institution");
  });

  it("the card form still states the payment is secured", () => {
    const addFunds = readFileSync(join(WEB_SRC, "pages", "AddFunds.tsx"), "utf8");
    expect(addFunds).toContain("Secured payment · 256-bit SSL encryption");
    expect(addFunds).toContain("Instant funding — all Nigerian cards accepted");
  });

  it("a missing bank name falls back to our own brand, not a vendor or a 'partner'", () => {
    for (const [dir, file] of [
      ["features/onboarding", "AccountState.tsx"],
      ["pages", "Dashboard.tsx"],
      ["pages", "FundWallet.tsx"],
    ] as const) {
      const source = readFileSync(join(WEB_SRC, dir, file), "utf8");
      expect(source).toContain('|| "PulsePay"');
    }
  });

  it("still renders the provider's real bank name when there is one", () => {
    // The fallback is only a fallback. Losing this would mean showing "Partner
    // Bank" where the customer's actual bank should be.
    const dashboard = readFileSync(join(WEB_SRC, "pages", "Dashboard.tsx"), "utf8");
    expect(dashboard).toContain("virtualAccount?.bankName ||");
    const accountState = readFileSync(
      join(WEB_SRC, "features", "onboarding", "AccountState.tsx"),
      "utf8",
    );
    expect(accountState).toContain("account?.bankName ||");
  });
});
