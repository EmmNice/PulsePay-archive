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
    expect(src).not.toContain('const MTN = ["0803"');
    expect(src).not.toMatch(/function detectNetwork\s*\(/);
  });

  it("does not default the network to MTN", () => {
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
    const src = read(join(MOBILE, "app", "data-plans.tsx"));
    expect(src).toContain("normaliseNetworkName(catalogueQ.data?.network)");
    expect(src).toContain("providerNetwork !== network");
  });

  it("says so when the prefix is unrecognised instead of guessing", () => {
    const src = read(join(MOBILE, "app", "airtime.tsx"));
    expect(src).toContain("We could not tell which network this number is on");
  });

  it("refuses to buy airtime with no network chosen", () => {
    const src = read(join(MOBILE, "app", "airtime.tsx"));
    expect(src).toContain("Choose the network for this number");
  });
});

describe("the duration groups come from the server", () => {
  it("the server supplies them with the catalogue", () => {
    const src = read(join(API, "dataPlans.ts"));
    expect(src).toContain("export function bucketsFor");
    expect(src).toContain("buckets: bucketsFor(plans)");
    expect(src).toContain("export function parseValidityDays");
  });

  it("neither client declares its own grouping constant any more", () => {
    for (const file of [join(WEB, "pages", "DataTopup.tsx"), join(MOBILE, "app", "data-plans.tsx")]) {
      const src = read(file);
      expect(src, file).not.toMatch(/const CADENCE_SECTIONS/);
      expect(src, file).toMatch(/catalogue(Q\.data)?\??\.?(data)?\??\.?buckets/);
    }
  });

  it("both clients pick a bundle the same way: a dropdown over the server's groups", () => {
    const web = read(join(WEB, "pages", "DataTopup.tsx"));
    const webPicker = read(join(WEB, "components", "DataBundlePicker.tsx"));
    const mobile = read(join(MOBILE, "app", "data-plans.tsx"));
    const mobileSheet = read(join(MOBILE, "components", "DataBundleSheet.tsx"));

    expect(web).toContain("<DataBundlePicker");
    expect(web).toContain("buckets={buckets}");
    expect(mobile).toContain("<DataBundleSheet");
    expect(mobile).toContain("buckets={buckets}");

    for (const [name, src] of [["web picker", webPicker], ["mobile sheet", mobileSheet]] as const) {
      expect(src, name).toContain("p.bucket === filter");
      expect(src, name).toMatch(/label:\s*"?'?All"?'?/);
      expect(src, name).toContain("p.payable");
      expect(src, name).toContain("discountPercent");
      expect(src, name).toMatch(/Save /);
    }

    for (const [name, src] of [["web", web], ["mobile", mobile]] as const) {
      expect(src, name).not.toMatch(/const CADENCE_SECTIONS/);
    }
  });

  it("both clients title a plan with the size, not the whole marketing string", () => {
    for (const file of [join(WEB, "pages", "DataTopup.tsx"), join(MOBILE, "app", "data-plans.tsx")]) {
      const src = read(file);
      expect(src, file).toContain("headline");
      expect(src, file).toContain("detail");
    }
  });
});
