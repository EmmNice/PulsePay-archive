import { describe, it, expect } from "vitest";
import { DISCO_IDS, NETWORK_IDS, BROADBAND_PROVIDER_IDS } from "@workspace/nigeria";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { BILLER_BRAND_SEED } = await import("../migrate_biller_brands.js");

const byId = new Map(BILLER_BRAND_SEED.map((b) => [b.billerId, b]));

describe("the seed covers every sellable biller", () => {
  it("has a row for each mobile network", () => {
    for (const id of NETWORK_IDS) {
      expect(byId.has(id), `${id} has no brand row`).toBe(true);
      expect(byId.get(id)!.kind).toBe("network");
    }
  });

  it("has a row for each broadband provider", () => {
    for (const id of BROADBAND_PROVIDER_IDS) {
      expect(byId.has(id), `${id} has no brand row`).toBe(true);
      expect(byId.get(id)!.kind).toBe("broadband");
    }
  });

  it("has a row for each electricity DISCO", () => {
    for (const id of DISCO_IDS) {
      expect(byId.has(id), `${id} has no brand row`).toBe(true);
      expect(byId.get(id)!.kind).toBe("disco");
    }
  });

  it("has a row for each cable provider", () => {
    for (const id of ["DSTV", "GOTV", "Startimes"]) {
      expect(byId.has(id), `${id} has no brand row`).toBe(true);
      expect(byId.get(id)!.kind).toBe("cable");
    }
  });
});

describe("each seeded row is usable", () => {
  it("has no duplicate biller ids", () => {
    expect(byId.size).toBe(BILLER_BRAND_SEED.length);
  });

  it("carries a resolvable domain, since that is the only input to a logo URL", () => {
    for (const b of BILLER_BRAND_SEED) {
      expect(b.domain, b.billerId).toBeTruthy();
      expect(b.domain, b.billerId).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
    }
  });

  it("carries a drawable tile for the moment before a logo arrives", () => {
    for (const b of BILLER_BRAND_SEED) {
      expect(b.mark, b.billerId).toBeTruthy();
      expect(b.bg, b.billerId).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(b.fg, b.billerId).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });

  it("gives the foreground enough contrast against the background to read", () => {
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
      const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };

    for (const b of BILLER_BRAND_SEED) {
      const [hi, lo] = [luminance(b.bg), luminance(b.fg)].sort((x, y) => y - x);
      const ratio = (hi + 0.05) / (lo + 0.05);
      expect(ratio, `${b.billerId} (${b.fg} on ${b.bg})`).toBeGreaterThan(3);
    }
  });
});

describe("a corrected seed value also reaches rows that already exist", () => {
  it("still seeds T2's readable foreground", () => {
    const t2 = byId.get("9mobile")!;
    expect(t2.fg).toBe("#111111");
    expect(t2.bg).toBe("#FF6B00");
  });

  it("carries a matching UPDATE for deployments that already hold the old value", async () => {
    const { billerBrandCommands } = await import("../migrate_biller_brands.js");
    const correction = billerBrandCommands().find(
      (s) => /UPDATE biller_brands/i.test(s) && /fg_color/i.test(s),
    );
    expect(correction, "no fg_color correction found").toBeTruthy();

    expect(correction).toMatch(/biller_id = '9mobile'/);
    expect(correction).toMatch(/fg_color = '#FFFFFF'/);
    expect(correction).toMatch(/SET fg_color = '#111111'/);
    expect(correction).not.toMatch(/SET bg_color/);
  });
});
