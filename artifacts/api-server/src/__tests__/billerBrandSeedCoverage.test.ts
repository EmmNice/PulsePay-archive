/**
 * Every biller PulsePay sells must have a brand row.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug this would have caught
 *
 * Customers on the broadband screen saw a grey tile reading `SPE`.
 *
 * Nothing was broken. `BILLER_BRAND_SEED` held fifteen rows — four networks, three cable
 * providers, eight DISCOs — and broadband was added as a product afterwards. `listBrands()` can
 * only return rows that exist, so no logo URL was ever composed for Smile or Spectranet, and both
 * clients did what they are designed to do with an unknown biller: `fallbackBrand()`, which draws
 * the first three letters of the id on neutral slate.
 *
 * That is the failure mode of a seed list maintained by hand next to a catalogue maintained
 * elsewhere. Nobody edits the wrong file; somebody adds a product and does not know this file
 * exists. So the seed is checked against the canonical catalogues rather than against a count —
 * a count would have been satisfied by the fifteen rows that were already there.
 *
 * The direction matters. This asserts the seed is not MISSING anything sellable. It deliberately
 * does not forbid extra rows: a brand can legitimately be seeded before the product routes accept
 * it, and an extra row costs one unused database row, whereas a missing one is visible to every
 * customer.
 */
import { describe, it, expect } from "vitest";
import { DISCO_IDS, NETWORK_IDS, BROADBAND_PROVIDER_IDS } from "@workspace/nigeria";

/*
 * `migrate_biller_brands.ts` imports the connection pool at module scope, so it demands a
 * connection string before any of its exports can be read. Nothing here opens a connection — the
 * seed is a plain array — so a placeholder is enough, and `??=` leaves a real one alone. Assigned
 * before the dynamic import because a static one would hoist above it.
 */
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
    /*
     * The assertion that was missing. `BROADBAND_PROVIDER_IDS` is what the broadband screen
     * renders and what `POST /api/data/topup` accepts as `provider`, so anything in it is
     * sellable and therefore needs a brand.
     */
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
    /*
     * Listed literally because there is no shared cable catalogue to read from — unlike the three
     * groups above, these ids live only in the clients and in `POST /api/cable/subscribe`. That
     * asymmetry is itself worth recording: cable is the group most likely to drift next.
     *
     * `Startimes` in mixed case is what the API is sent, and is deliberately not normalised.
     */
    for (const id of ["DSTV", "GOTV", "Startimes"]) {
      expect(byId.has(id), `${id} has no brand row`).toBe(true);
      expect(byId.get(id)!.kind).toBe("cable");
    }
  });
});

describe("each seeded row is usable", () => {
  it("has no duplicate biller ids", () => {
    /*
     * `biller_brands_biller_id_idx` is unique and the insert is ON CONFLICT DO NOTHING, so a
     * duplicate here would silently seed only the first of the pair — the second brand's colours
     * would just never appear, with no error anywhere.
     */
    expect(byId.size).toBe(BILLER_BRAND_SEED.length);
  });

  it("carries a resolvable domain, since that is the only input to a logo URL", () => {
    for (const b of BILLER_BRAND_SEED) {
      expect(b.domain, b.billerId).toBeTruthy();
      // A hostname with at least one dot and no scheme, path or spaces — what `normaliseDomain`
      // reduces an operator's input to, and what the CDN is given.
      expect(b.domain, b.billerId).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
    }
  });

  it("carries a drawable tile for the moment before a logo arrives", () => {
    /*
     * The brand colour is what is on screen during image decode and what remains if the CDN never
     * answers, so an absent one is a blank tile on a payment screen — the exact objection the
     * clients' own brand catalogue raises against remote logos.
     */
    for (const b of BILLER_BRAND_SEED) {
      expect(b.mark, b.billerId).toBeTruthy();
      expect(b.bg, b.billerId).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(b.fg, b.billerId).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });

  it("gives the foreground enough contrast against the background to read", () => {
    /*
     * Cheap luminance check, not a WCAG audit. It exists because the marks are wordmarks drawn in
     * `fg` on `bg` at 28–40px, and the one mistake that is easy to make when adding a brand is
     * pairing white text with a bright colour — which is invisible rather than merely ugly. MTN's
     * yellow with white text would fail this; MTN's yellow with near-black passes.
     */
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
  /*
   * The trap this guards, which the Airtel domain fell into first.
   *
   * The seed insert is `ON CONFLICT (biller_id) DO NOTHING` — right, because it protects an
   * operator's edits from being reverted on every deploy. The consequence is that editing a seed
   * value fixes a fresh database and NOTHING else. Every existing deployment keeps the old value,
   * and every test that reads `BILLER_BRAND_SEED` passes, so the fix looks complete.
   *
   * So a colour correction needs both halves: the seed, for new databases, and a narrow UPDATE,
   * for the ones that already have the row. This asserts the pair stays in agreement.
   */
  it("still seeds T2's readable foreground", () => {
    const t2 = byId.get("9mobile")!;
    expect(t2.fg).toBe("#111111");
    // The brand colour is not what was wrong, and must not drift while fixing the text.
    expect(t2.bg).toBe("#FF6B00");
  });

  it("carries a matching UPDATE for deployments that already hold the old value", async () => {
    const { billerBrandCommands } = await import("../migrate_biller_brands.js");
    const correction = billerBrandCommands().find(
      (s) => /UPDATE biller_brands/i.test(s) && /fg_color/i.test(s),
    );
    expect(correction, "no fg_color correction found").toBeTruthy();

    /*
     * Narrow, and that is the property worth pinning rather than the exact SQL. An unscoped
     * `UPDATE ... SET fg_color` would overwrite every brand's foreground on every boot, including
     * ones an operator had deliberately set.
     */
    expect(correction).toMatch(/biller_id = '9mobile'/);
    expect(correction).toMatch(/fg_color = '#FFFFFF'/);
    expect(correction).toMatch(/SET fg_color = '#111111'/);
    // Idempotent by construction: matching on the old value means a second run does nothing.
    expect(correction).not.toMatch(/SET bg_color/);
  });
});
