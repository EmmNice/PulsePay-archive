/**
 * Network detection and plan grouping, on both platforms.
 *
 * Three reported problems, all of which were about a client deciding something it had
 * no business deciding:
 *
 *   1. The mobile screens never detected the network. The chip defaulted to `'MTN'` and
 *      the customer had to notice.
 *   2. Worse, the Buy Data screen showed "MTN" selected next to a plan list headed
 *      "GLO · live prices" for the same number — the chip was the untouched default and
 *      the header was the provider's answer, with nothing reconciling them. The chip is
 *      what gets posted and forwarded to the telco, so that mismatch buys on the wrong
 *      network's product key.
 *   3. Plans were dumped all at once, grouped by a `cadence` constant duplicated in both
 *      clients, with the provider's raw bundle string as the tile title.
 *
 * These are source assertions on purpose: the behaviour lives in React screens that this
 * suite has no DOM to render, and the properties worth keeping are structural — which
 * module the detection comes from, and who decides the groups.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");
const API = join(import.meta.dirname, "..", "..", "..", "api-server", "src");

const read = (p: string) => readFileSync(p, "utf8");

const SCREENS = [
  { name: "web airtime", file: join(WEB, "pages", "Airtime.tsx") },
  { name: "web data", file: join(WEB, "pages", "DataTopup.tsx") },
  { name: "mobile airtime", file: join(MOBILE, "app", "airtime.tsx") },
  { name: "mobile data", file: join(MOBILE, "app", "data-plans.tsx") },
];

describe.each(SCREENS)("$name", ({ file }) => {
  const src = read(file);

  it("detects the network from the shared table", () => {
    expect(src).toContain("@workspace/nigeria");
    expect(src).toContain("detectNetwork");
  });

  it("carries no private prefix table of its own", () => {
    // Two byte-identical copies used to live in the web pages, both missing MTN's 0810
    // and 0814 and Glo's 0811.
    expect(src).not.toContain('const MTN = ["0803"');
    expect(src).not.toMatch(/function detectNetwork\s*\(/);
  });

  it("does not default the network to MTN", () => {
    // The default WAS the bug. Nothing about a number the customer has not typed yet
    // says MTN.
    expect(src).not.toMatch(/useState\(\s*['"]MTN['"]\s*\)/);
    expect(src).not.toMatch(/useState<string>\(\s*['"]MTN['"]\s*\)/);
  });
});

describe("the mobile screens react to what the customer types", () => {
  it("detects on every keystroke rather than on submit", () => {
    for (const file of [join(MOBILE, "app", "airtime.tsx"), join(MOBILE, "app", "data-plans.tsx")]) {
      const src = read(file);
      expect(src, file).toContain("handlePhoneChange");
      expect(src, file).toContain("const detected = detectNetwork(cleaned)");
    }
  });

  it("lets the provider's answer overrule the guess on the data screen", () => {
    // The provider knows about ported numbers; a prefix table cannot.
    const src = read(join(MOBILE, "app", "data-plans.tsx"));
    expect(src).toContain("normaliseNetworkName(catalogueQ.data?.network)");
    expect(src).toContain("providerNetwork !== network");
  });

  it("says so when the prefix is unrecognised instead of guessing", () => {
    const src = read(join(MOBILE, "app", "airtime.tsx"));
    expect(src).toContain("We could not tell which network this number is on");
  });

  it("refuses to buy airtime with no network chosen", () => {
    // Airtime has no catalogue lookup to correct a wrong chip: the chip IS the network.
    const src = read(join(MOBILE, "app", "airtime.tsx"));
    expect(src).toContain("Choose the network for this number");
  });
});

describe("the duration groups come from the server", () => {
  it("the server supplies them with the catalogue", () => {
    const src = read(join(API, "dataPlans.ts"));
    expect(src).toContain("export function bucketsFor");
    expect(src).toContain("buckets: bucketsFor(plans)");
    // And a numeric duration, so no client has to re-parse "30 Days".
    expect(src).toContain("export function parseValidityDays");
  });

  it("neither client declares its own grouping constant any more", () => {
    for (const file of [join(WEB, "pages", "DataTopup.tsx"), join(MOBILE, "app", "data-plans.tsx")]) {
      const src = read(file);
      // The declaration, not the word: both files still mention the old constant in a
      // comment explaining why it is gone, and that comment is worth keeping.
      expect(src, file).not.toMatch(/const CADENCE_SECTIONS/);
      expect(src, file).toMatch(/catalogue(Q\.data)?\??\.?(data)?\??\.?buckets/);
    }
  });

  it("both clients pick a bundle the same way: a dropdown over the server's groups", () => {
    /*
     * ── PARITY, restored deliberately. ─────────────────────────────────────────
     *
     * This used to require both clients to carry `bucketId` + `visiblePlans` — one duration
     * group rendered inline at a time. That layout was itself the bug: on a long catalogue
     * (MTN monthly is ~30 bundles) it pushed the commit button below the fold, reported on
     * mobile as "look at data, nowhere to pay". Both clients now use a fixed-height dropdown
     * that opens a list, with the duration groups as a FILTER inside it — which is also what
     * made "All" possible, something one-group-at-a-time could not offer.
     *
     * The two apps cannot share a component (React Native vs DOM), so what is asserted is the
     * CONTRACT they share: the same server-owned groups, the same filter behaviour, and the
     * same server-priced fields. That is what keeps the phone and the browser from disagreeing.
     */
    const web = read(join(WEB, "pages", "DataTopup.tsx"));
    const webPicker = read(join(WEB, "components", "DataBundlePicker.tsx"));
    const mobile = read(join(MOBILE, "app", "data-plans.tsx"));
    const mobileSheet = read(join(MOBILE, "components", "DataBundleSheet.tsx"));

    // Both screens hand the server's buckets to their picker rather than rendering inline.
    expect(web).toContain("<DataBundlePicker");
    expect(web).toContain("buckets={buckets}");
    expect(mobile).toContain("<DataBundleSheet");
    expect(mobile).toContain("buckets={buckets}");

    // Both pickers filter on the server's bucket id and offer "All".
    for (const [name, src] of [["web picker", webPicker], ["mobile sheet", mobileSheet]] as const) {
      expect(src, name).toContain("p.bucket === filter");
      expect(src, name).toMatch(/label:\s*"?'?All"?'?/);
      // Both show the SERVER's payable/discount, never a client-computed one.
      expect(src, name).toContain("p.payable");
      expect(src, name).toContain("discountPercent");
      expect(src, name).toMatch(/Save /);
    }

    // Neither client invents its own group list.
    for (const [name, src] of [["web", web], ["mobile", mobile]] as const) {
      expect(src, name).not.toMatch(/const CADENCE_SECTIONS/);
    }
  });

  it("both clients title a plan with the size, not the whole marketing string", () => {
    // "135MB (WhatsApp, Twitter, Facebook,TikTok, snapchat, …)" was the title.
    for (const file of [join(WEB, "pages", "DataTopup.tsx"), join(MOBILE, "app", "data-plans.tsx")]) {
      const src = read(file);
      expect(src, file).toContain("headline");
      expect(src, file).toContain("detail");
    }
  });
});
