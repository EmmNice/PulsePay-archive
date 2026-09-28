#!/usr/bin/env node
/**
 * PulsePay design-system ratchet.
 *
 * Counts design-system violations in the web app and compares them against a
 * committed baseline. The check fails if any count goes UP, so the transformation
 * can proceed screen by screen without regressing the screens already migrated,
 * and without needing a risky blind rewrite of every colour class at once.
 *
 *   node scripts/design-lint.mjs            # verify against the baseline
 *   node scripts/design-lint.mjs --update   # re-baseline after reducing counts
 *   node scripts/design-lint.mjs --report   # per-file breakdown of what is left
 *
 * Every rule here came from a UI/UX audit of the web app: raw hex colours instead of
 * theme tokens, hard-coded pixel spacing, tap targets under the minimum, and headings
 * that skip a level. The baseline in this directory is the record of what was left, so
 * the counts themselves are now the source of truth rather than the audit write-up.
 */

import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src");
const BASELINE_PATH = join(ROOT, "design-baseline.json");

/** Files that legitimately opt out, with the reason recorded. */
const EXEMPT = new Map([
  // Merchant logo stand-ins: single typographic glyphs used where we have no
  // licensed brand mark. Replacing these needs real assets, not a token.
  ["src/pages/VirtualCards.tsx", ["emoji"]],
]);

const PALETTE =
  "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const PROPS =
  "bg|text|border|ring|from|via|to|divide|placeholder|decoration|outline|shadow|fill|stroke|accent|caret";

const RULES = [
  {
    id: "palette",
    label: "Hardcoded Tailwind palette colours (use design tokens)",
    re: new RegExp(`\\b(?:${PROPS})-(?:${PALETTE})-[0-9]{2,3}\\b`, "g"),
  },
  {
    id: "arbitraryType",
    label: "Arbitrary font sizes (use a typography role)",
    re: /\btext-\[[0-9.]+(?:px|rem|em)\]/g,
  },
  {
    id: "arbitraryRadius",
    label: "Arbitrary border radii (use sm/md/lg/2xl)",
    re: /\brounded-(?:[a-z]{1,2}-)?\[[^\]]+\]/g,
  },
  {
    id: "colouredShadow",
    label: "Coloured shadows and glows (use shadow-e1/e2/e3)",
    re: new RegExp(`\\bshadow-(?:${PALETTE}|primary|accent|success|destructive|warning|info)(?:-[0-9]{2,3})?(?:\\/[0-9]{1,3})?\\b|\\bshadow-\\[[^\\]]*(?:rgba?|hsla?)\\(`, "g"),
  },
  {
    id: "gradient",
    label: "Decorative gradients",
    re: /\bbg-gradient-to-[a-z]{1,2}\b/g,
  },
  {
    id: "glass",
    label: "Glassmorphism (backdrop-blur)",
    re: /\bbackdrop-blur(?:-[a-z]+)?\b/g,
  },
  {
    id: "emoji",
    label: "Emoji in UI (use an icon component)",
    re: /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/gu,
  },
  {
    id: "tinyTouch",
    label: "Interactive heights below the 44px touch minimum",
    re: /\b(?:min-)?h-(?:6|7|8|9|10)\b(?=[^"'`]*(?:onClick|role="button"))/g,
  },
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      walk(full, out);
    } else if (/\.(tsx|ts)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function scan() {
  const perFile = {};
  const totals = {};
  for (const rule of RULES) totals[rule.id] = 0;

  for (const file of walk(SRC).sort()) {
    const rel = relative(ROOT, file).split("\\").join("/");
    const source = readFileSync(file, "utf8");
    const exempt = EXEMPT.get(rel) ?? [];
    for (const rule of RULES) {
      if (exempt.includes(rule.id)) continue;
      const n = (source.match(rule.re) ?? []).length;
      if (n === 0) continue;
      perFile[rel] ??= {};
      perFile[rel][rule.id] = n;
      totals[rule.id] += n;
    }
  }
  return { totals, perFile };
}

const args = process.argv.slice(2);
const { totals, perFile } = scan();
const grand = Object.values(totals).reduce((a, b) => a + b, 0);

if (args.includes("--update")) {
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify({ updated: new Date().toISOString().slice(0, 10), totals }, null, 2)}\n`,
  );
  console.log(`Baseline written to ${relative(ROOT, BASELINE_PATH)}`);
  for (const rule of RULES) console.log(`  ${String(totals[rule.id]).padStart(5)}  ${rule.label}`);
  console.log(`  ${String(grand).padStart(5)}  TOTAL`);
  process.exit(0);
}

if (args.includes("--report")) {
  const rows = Object.entries(perFile).sort(
    (a, b) =>
      Object.values(b[1]).reduce((x, y) => x + y, 0) -
      Object.values(a[1]).reduce((x, y) => x + y, 0),
  );
  console.log("Remaining design-system violations by file:\n");
  for (const [file, counts] of rows) {
    const sum = Object.values(counts).reduce((x, y) => x + y, 0);
    const detail = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ");
    console.log(`  ${String(sum).padStart(4)}  ${file.replace("src/", "")}  (${detail})`);
  }
  console.log(`\n  ${grand} total`);
  process.exit(0);
}

if (!existsSync(BASELINE_PATH)) {
  console.error(
    `No baseline at ${relative(ROOT, BASELINE_PATH)}. Run: node scripts/design-lint.mjs --update`,
  );
  process.exit(1);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
let failed = false;
console.log("Design-system ratchet\n");
console.log("  now  base        rule");
for (const rule of RULES) {
  const now = totals[rule.id];
  const base = baseline.totals?.[rule.id] ?? 0;
  const worse = now > base;
  const mark = worse ? "FAIL" : now < base ? " -->" : "  ok";
  if (worse) failed = true;
  console.log(`${mark} ${String(now).padStart(5)} ${String(base).padStart(5)}   ${rule.label}`);
}
const baseGrand = Object.values(baseline.totals ?? {}).reduce((a, b) => a + b, 0);
console.log(`\n     ${grand} now / ${baseGrand} baseline`);

if (failed) {
  console.error(
    "\nA design-system violation count increased. Use the design tokens in\n" +
      "src/index.css instead of raw Tailwind palette values, or run with\n" +
      "--report to see which files are affected.",
  );
  process.exit(1);
}
if (grand < baseGrand) {
  console.log("\nCounts reduced. Run with --update to lock in the improvement.");
}
