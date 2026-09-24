import { describe, it, expect } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

const WEB_SRC = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");

const TREES = [
  { app: "web", root: WEB_SRC },
  { app: "mobile", root: join(MOBILE, "app") },
  { app: "mobile", root: join(MOBILE, "components") },
];

interface Rule {
  claim: string;
  pattern: RegExp;
  why: string;
  wasRemoved: string;
  exempt?: string[];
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
  {
    claim: "a hand-typed CBN reactivation ceiling",
    pattern: /₦\s?20,000\s?\/?\s?day|₦\s?20,000 daily/i,
    why: "Import CBN_REACTIVATION_DAILY_LIMIT_LABEL from @workspace/nigeria instead. The server enforces this figure in limits.ts and it had six hand-typed copies across the clients, none of which tracked it.",
    wasRemoved: "a ₦20,000 daily transaction limit will apply for 24 hours",
    exempt: [
      "pages/Terms.tsx",
    ],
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

function renderedText(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, " ")
    .replace(/["'`](?:https?:)?\/[^"'`\n]*["'`]/g, '""');
}

describe("every rule still matches the copy it was written to catch", () => {
  it.each(RULES)("$claim", ({ pattern, wasRemoved }) => {
    expect(wasRemoved).toMatch(pattern);
  });
});

describe("every exemption points at a file that exists", () => {
  const exemptions = RULES.flatMap((r) => (r.exempt ?? []).map((rel) => ({ claim: r.claim, rel })));

  it("there is at least one, or this sweep is vacuous", () => {
    expect(exemptions.length).toBeGreaterThan(0);
  });

  it.each(exemptions)("$claim exempts $rel, which exists", ({ rel }) => {
    expect(existsSync(join(WEB_SRC, rel))).toBe(true);
  });
});

describe.each(TREES)("$app: $root", ({ root }) => {
  const files = sourceFiles(root);

  it("has files to check (a silently empty sweep would pass forever)", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(RULES)("claims no $claim in rendered copy", ({ pattern, why, exempt }) => {
    const offenders: string[] = [];

    for (const file of files) {
      const normalised = file.split(sep).join("/");
      if (exempt?.some((rel) => normalised.endsWith(`/${rel}`))) continue;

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
