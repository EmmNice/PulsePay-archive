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

const THIRD_PARTY_EUPHEMISMS = [
  "banking partner",
  "partner bank",
  "our provider",
  "our partner",
  "third party",
  "third-party",
  "Sandbox:",
];

const DISCLOSURE_FILES = ["Terms.tsx", "Privacy.tsx", "Services.tsx", "brand.ts"];

const ADMIN_ONLY_FILES = [
  "pages/Admin.tsx",
  "components/admin/TransactionTrace.tsx",
  "components/admin/SupportCenter.tsx",
  "components/admin/billCatalogue/BillCatalogue.tsx",
  "components/admin/InboundFundingReconciliation.tsx",
  // Staff Identity console: shows which provider (9PSB) confirmed an identity and how.
  "components/admin/IdentityVaultPanel.tsx",
];

function isAdminOnly(file: string): boolean {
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

function renderedText(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, " ")
    .replace(/["'`](?:https?:)?\/[^"'`\n]*["'`]/g, '""');
}

describe.each(TREES)("$app: $root", ({ root }) => {
  const files = sourceFiles(root);

  it("has files to check (a silently empty sweep would pass forever)", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(VENDORS)("names no provider called %s in rendered copy", (vendor) => {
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
  const brand = readFileSync(join(WEB_SRC, "lib", "brand.ts"), "utf8");
  const note = /RECEIPT_PLATFORM_NOTE\s*=\s*\n?\s*"([^"]+)"/.exec(brand)?.[1] ?? "";

  it("finds the constant, so this is not a vacuous sweep", () => {
    expect(note.length).toBeGreaterThan(40);
  });

  it("makes no claim about who is licensed or who holds the money", () => {
    expect(note).not.toMatch(/licen[cs]ed|powered by|held (by|with|at)/i);
  });

  it("speaks as PulsePay about the work PulsePay does", () => {
    expect(note).toMatch(/\bwe build\b/i);
  });

  it("carries no handoff construction", () => {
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
    for (const forbidden of [...VENDORS, "NDIC"]) {
      expect(note, forbidden).not.toMatch(new RegExp(`\\b${forbidden}\\b`, "i"));
    }
  });
});

describe("customer-facing KYC copy speaks as PulsePay", () => {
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
        if (file.split(sep).join("/").endsWith(`/${rel}`)) continue;
        const src = readFileSync(file, "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, " ")
          .replace(/(^|[^:])\/\/.*$/gm, "$1");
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
  it("no customer-facing page claims a licensed institution holds the money", () => {
    for (const rel of [
      join("pages", "Services.tsx"),
      join("pages", "Signup.tsx"),
      join("components", "TrustBadges.tsx"),
      join("features", "marketing", "content.ts"),
      join("lib", "brand.ts"),
    ]) {
      const src = readFileSync(join(WEB_SRC, rel), "utf8");
      expect(src, rel).not.toMatch(/licen[cs]ed (financial|bank)|money (is )?held (by|with|at)/i);
    }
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
    const dashboard = readFileSync(join(WEB_SRC, "pages", "Dashboard.tsx"), "utf8");
    expect(dashboard).toContain("virtualAccount?.bankName ||");
    const accountState = readFileSync(
      join(WEB_SRC, "features", "onboarding", "AccountState.tsx"),
      "utf8",
    );
    expect(accountState).toContain("account?.bankName ||");
  });
});
