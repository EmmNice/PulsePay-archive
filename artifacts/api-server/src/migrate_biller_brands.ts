/**
 * The biller catalogue, moved out of the app bundle and into the database.
 *
 * WHY THIS IS A MIGRATION
 * ─────────────────────────────────────────────────────────────────────────────
 * Deploys do not run `drizzle-kit push`, so a table that exists only in
 * `schema.ts` does not exist in production. The public brands endpoint would
 * answer every request with "relation does not exist", and because the clients
 * fall back to their compiled-in catalogue the symptom would be "logos never
 * appear" with no error anyone would notice.
 *
 * WHY THE SEED MATCHES THE HARDCODED ARRAY EXACTLY
 * ─────────────────────────────────────────────────────────────────────────────
 * The marks and colours below are copied verbatim from
 * `pulsepay-mobile/lib/providerBrands.ts`, including the deliberate oddities
 * documented there: `9mobile` keeps its id while showing the label "T2" (the id
 * is what the airtime API and `detectNetwork()` use, so renaming it is a silent
 * payment failure), `Startimes` keeps its mixed case, and only the EIGHT DISCOs
 * that `POST /api/electricity/pay` actually accepts are listed — adding YEDC or
 * Kaduna would put a tile on screen that the API refuses, which the customer
 * discovers only after typing a meter number and an amount.
 *
 * Seeding identically means the switch to database-driven brands is a no-op
 * visually. The logos are additive.
 *
 * ⚠ THE DOMAINS ARE BEST-KNOWN, NOT VERIFIED
 * ─────────────────────────────────────────────────────────────────────────────
 * Logo resolution keys on the domain, and I have not confirmed every one of
 * these against the company's live site. A wrong domain produces a wrong logo or
 * a lettermark, not an error — which is exactly the kind of mistake that ships
 * quietly. They are seeded as a starting point and are editable by an admin, and
 * `logo_ok` records which ones actually resolved so they can be reviewed rather
 * than assumed.
 *
 * `ON CONFLICT DO NOTHING` on `biller_id`: this runs on every boot, and an
 * operator's corrected domain or uploaded logo must survive the next deploy.
 * Seeding is a first-run convenience, not a source of truth that overwrites
 * humans.
 */
import { pool } from "./db.js";

interface SeedBrand {
  billerId: string;
  /*
   * `broadband` is the fourth, added with Smile and Spectranet. Kept as a closed union rather than
   * a bare string so a typo becomes a compile error instead of a row the clients silently never
   * match — which is exactly the shape of the bug that left broadband with no brand at all.
   */
  kind: "network" | "cable" | "disco" | "broadband";
  label: string;
  hint?: string;
  domain: string;
  mark: string;
  bg: string;
  fg: string;
  sort: number;
}

/** Verbatim from providerBrands.ts, plus a domain for logo resolution. */
export const BILLER_BRAND_SEED: SeedBrand[] = [
  // ── Networks ───────────────────────────────────────────────────────────────
  { billerId: "MTN",       kind: "network", label: "MTN",    domain: "mtn.ng",          mark: "MTN",    bg: "#FFCC00", fg: "#111111", sort: 10 },
  { billerId: "Airtel",    kind: "network", label: "Airtel", domain: "airtel.com",      mark: "airtel", bg: "#E40000", fg: "#FFFFFF", sort: 20 },
  { billerId: "Glo",       kind: "network", label: "Glo",    domain: "gloworld.com",    mark: "glo",    bg: "#00A651", fg: "#FFFFFF", sort: 30 },
  // Label is T2 (the network rebranded); the ID stays `9mobile` because that is
  // what the purchase API and phone-prefix detection both use.
  /*
   * Near-black on the orange, not white. White on `#FF6B00` is a 2.86:1 contrast ratio — under the
   * 3:1 floor for large text, and this tile is the one customers actually read: the note further
   * down records that nothing resolves at the logo CDN for 9mobile or T2, so the drawn wordmark is
   * never covered by real artwork the way MTN's and DStv's are.
   *
   * The BRAND COLOUR is unchanged, deliberately. It came from supplied artwork and it is the thing
   * a customer scans a row of tiles for; the wordmark colour is secondary to it. Darkening the
   * text to fix legibility while keeping the orange exact is the same trade MTN's tile already
   * makes with its yellow.
   */
  { billerId: "9mobile",   kind: "network", label: "T2",     domain: "t2.ng",           mark: "T2",     bg: "#FF6B00", fg: "#111111", sort: 40 },

  // ── Cable TV ───────────────────────────────────────────────────────────────
  { billerId: "DSTV",      kind: "cable",   label: "DStv",      domain: "dstv.com",         mark: "DStv", bg: "#0067B1", fg: "#FFFFFF", sort: 10 },
  { billerId: "GOTV",      kind: "cable",   label: "GOtv",      domain: "gotvafrica.com",   mark: "GOtv", bg: "#A6CE39", fg: "#14310A", sort: 20 },
  { billerId: "Startimes", kind: "cable",   label: "StarTimes", domain: "startimes.com.ng", mark: "ST",   bg: "#E8500E", fg: "#FFFFFF", sort: 30 },

  /*
   * ── Broadband ──────────────────────────────────────────────────────────────
   *
   * Absent until now, and that absence is the whole of the "Spectranet shows a grey SPE tile"
   * complaint. `listBrands()` can only return rows that exist, so no logo URL was ever composed
   * for either provider and both clients fell through to `fallbackBrand()`, which draws the first
   * three letters of the id on neutral slate. Nothing was broken; the catalogue was simply short
   * by two rows, because broadband was added as a product after this seed was written.
   *
   * The ids are `Smile` and `Spectranet` exactly as `BROADBAND_PROVIDER_IDS` spells them — the
   * lookup on both clients is by biller id, so a tidied-up spelling here would leave the tiles
   * looking exactly as broken as before while appearing fixed in the database.
   *
   * `kind: "broadband"` rather than reusing `network`. The mobile screen currently asks for
   * `network`, which works only because the lookup is by id — but the two are genuinely different
   * catalogues (one is chosen from a phone number, the other from an explicit tap) and a client
   * that wants to list "the broadband providers" needs to be able to ask.
   *
   * Colours are measured from each brand's own logo artwork rather than guessed, because this file
   * already carries the scar of a guess: GOtv was seeded with Airtel's red. Sampling the published
   * wordmarks gives Spectranet a deep navy (#203080 dominant, and their own stylesheet declares
   * #2B328B) and Smile a lime green (#B0D030 dominant, stylesheet #B0D235). Both readings agree,
   * which is the only reason either is here.
   *
   * No `hint`. Coverage would be the useful thing to say, and the only sources for it are
   * third-party blogs — an out-of-date city list on a payment screen is the same kind of error as
   * a wrong brand colour, so it is left out rather than approximated.
   */
  { billerId: "Smile",      kind: "broadband", label: "Smile",      domain: "smile.com.ng",      mark: "smile", bg: "#B0D235", fg: "#14310A", sort: 10 },
  { billerId: "Spectranet", kind: "broadband", label: "Spectranet", domain: "spectranet.com.ng", mark: "spec",  bg: "#2B328B", fg: "#FFFFFF", sort: 20 },

  // ── Electricity ────────────────────────────────────────────────────────────
  { billerId: "IKEJA", kind: "disco", label: "Ikeja Electric",          domain: "ikejaelectric.com",     mark: "IE",    bg: "#C8102E", fg: "#FFFFFF", sort: 10, hint: "Lagos mainland — Ikeja, Shomolu, Oshodi" },
  { billerId: "EKO",   kind: "disco", label: "Eko Electric",            domain: "ekedp.com",             mark: "EKO",   bg: "#0B6E4F", fg: "#FFFFFF", sort: 20, hint: "Lagos island — Lekki, Ajah, Victoria Island" },
  { billerId: "AEDC",  kind: "disco", label: "Abuja Electric",          domain: "abujaelectricity.com",  mark: "AEDC",  bg: "#1F4E9C", fg: "#FFFFFF", sort: 30, hint: "FCT, Niger, Kogi, Nasarawa" },
  { billerId: "PHED",  kind: "disco", label: "Port Harcourt Electric",  domain: "phed.com.ng",           mark: "PHED",  bg: "#00707A", fg: "#FFFFFF", sort: 40, hint: "Rivers, Bayelsa, Cross River, Akwa Ibom" },
  { billerId: "KANO",  kind: "disco", label: "Kano Electric",           domain: "kedco.ng",              mark: "KEDCO", bg: "#6B3FA0", fg: "#FFFFFF", sort: 50, hint: "Kano, Jigawa, Katsina" },
  { billerId: "ENUGU", kind: "disco", label: "Enugu Electric",          domain: "enugudisco.com",        mark: "EEDC",  bg: "#0E7C3A", fg: "#FFFFFF", sort: 60, hint: "Enugu, Anambra, Abia, Imo, Ebonyi" },
  { billerId: "IBEDC", kind: "disco", label: "Ibadan Electric",         domain: "ibedc.com",             mark: "IBEDC", bg: "#B8860B", fg: "#141414", sort: 70, hint: "Oyo, Ogun, Osun, Kwara" },
  { billerId: "BEDC",  kind: "disco", label: "Benin Electric",          domain: "bedcpower.com",         mark: "BEDC",  bg: "#1B5E7E", fg: "#FFFFFF", sort: 80, hint: "Edo, Delta, Ondo, Ekiti" },
];

export function billerBrandCommands(): string[] {
  return [
    `
    CREATE TABLE IF NOT EXISTS biller_brands (
      id serial PRIMARY KEY,
      biller_id varchar NOT NULL,
      kind varchar NOT NULL,
      label text NOT NULL,
      hint text,
      domain text,
      logo_url text,
      logo_checked_at timestamp,
      logo_ok boolean,
      mark text,
      bg_color text,
      fg_color text,
      is_active boolean NOT NULL DEFAULT true,
      sort_order integer NOT NULL DEFAULT 0,
      updated_by varchar,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    `,
    /*
     * One row per biller. Without this, "which logo for MTN?" has two answers and
     * the tile shown depends on row order.
     */
    `CREATE UNIQUE INDEX IF NOT EXISTS biller_brands_biller_id_idx ON biller_brands (biller_id);`,
    `CREATE INDEX IF NOT EXISTS biller_brands_kind_idx ON biller_brands (kind);`,
    /*
     * The dark-theme URL, added after the table shipped.
     *
     * Separate ADD COLUMN rather than editing the CREATE TABLE above, because the
     * table already exists in production — a change to the CREATE is a no-op there
     * and the column would never appear.
     */
    `ALTER TABLE biller_brands ADD COLUMN IF NOT EXISTS logo_url_dark text;`,

    /*
     * ── Operator-hosted logos, the hybrid-strategy escape hatch ────────────────
     *
     * Brandfetch has no usable mark for a handful of Nigerian billers — Glo, T2
     * (9mobile), and several DISCOs. For those an operator hosts a high-res asset
     * and stores its https URL here; the read path (`toPublicBrand`) returns it in
     * preference to the composed `logo_url`, and the refresh job never overwrites a
     * row that has one. `_dark` is optional and only needed when a single flat mark
     * does not read on a dark background. Added as separate columns because the
     * table already exists in production, so editing the CREATE above is a no-op
     * there. Populated via the admin panel (`updateBrand`), not seeded — the assets
     * are hosted out of band, so there is no correct URL to compile in here.
     */
    `ALTER TABLE biller_brands ADD COLUMN IF NOT EXISTS custom_logo_url text;`,
    `ALTER TABLE biller_brands ADD COLUMN IF NOT EXISTS custom_logo_url_dark text;`,

    /*
     * ── ONE-TIME CORRECTION: Airtel's domain had no logo ──────────────────────
     *
     * Seeded as `airtel.com.ng`, which is a real Airtel Nigeria address but which the
     * logo CDN has no record of — verified directly: `fallback/404` returns 404 for
     * `airtel.com.ng` and 200 for `airtel.com`, and brand search puts `airtel.com` top
     * with a score of 86. So the tile fell back to drawn initials while MTN, whose
     * domain does resolve, showed a real logo. That inconsistency is what a customer
     * notices.
     *
     * A one-time UPDATE is required because the seed below is `ON CONFLICT DO NOTHING`
     * — correct, so an operator's edits survive a deploy, but it also means a wrong
     * seeded value is never corrected by changing the seed.
     *
     * Scoped tightly: only the row that still holds the exact bad value, and only when
     * no human has vouched for a logo on it (`logo_ok IS NOT TRUE`). Nulling the URLs
     * lets the refresh job recompose them.
     *
     * NOT done for Glo or 9mobile. `gloworld.com` is genuinely Globacom's domain and the
     * CDN simply has no logo for it; `glo.com` does resolve but brand search ranks it
     * behind `glofiber.com`, so it cannot be confirmed as Globacom — and a confidently
     * wrong logo on a payment screen is worse than initials. Nothing resolves for
     * 9mobile/T2 at all. Both keep their drawn tiles until an operator supplies real
     * artwork.
     */
    `
    UPDATE biller_brands
       SET domain = 'airtel.com', logo_url = NULL, logo_url_dark = NULL,
           logo_checked_at = NULL, updated_at = now()
     WHERE biller_id = 'Airtel'
       AND domain = 'airtel.com.ng'
       AND logo_ok IS NOT TRUE;
    `,

    /*
     * ── ONE-TIME CORRECTION: T2's wordmark was unreadable on its own orange ───
     *
     * White on `#FF6B00` is 2.86:1, under the 3:1 floor for large text, and T2 is the one
     * network whose drawn tile is never replaced by real artwork — the note above records
     * that nothing resolves at the logo CDN for it. So this is what a customer reads while
     * choosing where to send money, permanently.
     *
     * Needed as an UPDATE for the same reason the Airtel domain did: the seed is
     * `ON CONFLICT DO NOTHING`, which correctly protects an operator's edits and therefore
     * also means a corrected seed value never reaches a row that already exists. Editing the
     * seed alone would have fixed this on a fresh database and nowhere else — which is the
     * more dangerous outcome, because the tests would pass.
     *
     * Scoped to the exact bad pair so it cannot touch a deliberate choice: only the `9mobile`
     * row, only while it still holds white on that orange. Idempotent — once updated it stops
     * matching, so this can run on every boot for ever. The background is deliberately left
     * alone; the brand colour came from supplied artwork and only legibility was wrong.
     */
    `
    UPDATE biller_brands
       SET fg_color = '#111111', updated_at = now()
     WHERE biller_id = '9mobile'
       AND bg_color = '#FF6B00'
       AND fg_color = '#FFFFFF';
    `,

    /*
     * ── ONE-TIME CORRECTION: logo_ok changed meaning ──────────────────────────
     *
     * `logo_ok` used to mean "our server probed this URL and it returned 200". That
     * probe is gone — Brandfetch blocks datacenter traffic, so it was measuring
     * that our server is a server, and it had additionally followed the 302 to
     * their hotlinking docs and recorded that 200 as success. Every row got
     * `logo_ok = true`.
     *
     * The column now means "a human vouched for this URL", and the refresh job
     * deliberately never overwrites such a row. So the stale `true` values made all
     * fifteen brands permanently unrefreshable — which is exactly what happened:
     * production sat at "light: 15, dark: 0" through two deploys because every row
     * looked operator-owned.
     *
     * Reset to NULL, narrowly. The three conditions together identify precisely the
     * rows the old probe wrote and cannot touch anything an operator has since
     * done:
     *
     *   logo_ok IS TRUE                      — only probe-written or human-vouched
     *   logo_url_dark IS NULL                — predates the dark column, so it was
     *                                          written before the probe was removed
     *   logo_url LIKE 'https://cdn.brandfetch.io/%'
     *                                        — composed by us, not pasted from
     *                                          somewhere a human hosted a mark
     *
     * Idempotent by construction: once the refresh composes a dark URL the row stops
     * matching, so this can run on every boot for ever without doing anything again.
     */
    `
    UPDATE biller_brands
       SET logo_ok = NULL
     WHERE logo_ok IS TRUE
       AND logo_url_dark IS NULL
       AND logo_url LIKE 'https://cdn.brandfetch.io/%';
    `,
  ];
}

export async function runBillerBrandMigration(): Promise<void> {
  for (const sql of billerBrandCommands()) {
    await pool.query(sql);
  }

  /*
   * Parameterised, one statement per brand.
   *
   * Not a single multi-row INSERT: fifteen small statements on a table this size
   * costs nothing, and one bad value fails one row instead of silently seeding
   * none of them on a fresh database.
   */
  for (const b of BILLER_BRAND_SEED) {
    await pool.query(
      `INSERT INTO biller_brands
         (biller_id, kind, label, hint, domain, mark, bg_color, fg_color, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (biller_id) DO NOTHING`,
      [b.billerId, b.kind, b.label, b.hint ?? null, b.domain, b.mark, b.bg, b.fg, b.sort],
    );
  }
}
