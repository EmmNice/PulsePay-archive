import { pool } from "./db.js";

interface SeedBrand {
  billerId: string;
  kind: "network" | "cable" | "disco" | "broadband";
  label: string;
  hint?: string;
  domain: string;
  mark: string;
  bg: string;
  fg: string;
  sort: number;
}

export const BILLER_BRAND_SEED: SeedBrand[] = [
  { billerId: "MTN",       kind: "network", label: "MTN",    domain: "mtn.ng",          mark: "MTN",    bg: "#FFCC00", fg: "#111111", sort: 10 },
  { billerId: "Airtel",    kind: "network", label: "Airtel", domain: "airtel.com",      mark: "airtel", bg: "#E40000", fg: "#FFFFFF", sort: 20 },
  { billerId: "Glo",       kind: "network", label: "Glo",    domain: "gloworld.com",    mark: "glo",    bg: "#00A651", fg: "#FFFFFF", sort: 30 },
  { billerId: "9mobile",   kind: "network", label: "T2",     domain: "t2.ng",           mark: "T2",     bg: "#FF6B00", fg: "#111111", sort: 40 },

  { billerId: "DSTV",      kind: "cable",   label: "DStv",      domain: "dstv.com",         mark: "DStv", bg: "#0067B1", fg: "#FFFFFF", sort: 10 },
  { billerId: "GOTV",      kind: "cable",   label: "GOtv",      domain: "gotvafrica.com",   mark: "GOtv", bg: "#A6CE39", fg: "#14310A", sort: 20 },
  { billerId: "Startimes", kind: "cable",   label: "StarTimes", domain: "startimes.com.ng", mark: "ST",   bg: "#E8500E", fg: "#FFFFFF", sort: 30 },

  { billerId: "Smile",      kind: "broadband", label: "Smile",      domain: "smile.com.ng",      mark: "smile", bg: "#B0D235", fg: "#14310A", sort: 10 },
  { billerId: "Spectranet", kind: "broadband", label: "Spectranet", domain: "spectranet.com.ng", mark: "spec",  bg: "#2B328B", fg: "#FFFFFF", sort: 20 },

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
    `CREATE UNIQUE INDEX IF NOT EXISTS biller_brands_biller_id_idx ON biller_brands (biller_id);`,
    `CREATE INDEX IF NOT EXISTS biller_brands_kind_idx ON biller_brands (kind);`,
    `ALTER TABLE biller_brands ADD COLUMN IF NOT EXISTS logo_url_dark text;`,

    `ALTER TABLE biller_brands ADD COLUMN IF NOT EXISTS custom_logo_url text;`,
    `ALTER TABLE biller_brands ADD COLUMN IF NOT EXISTS custom_logo_url_dark text;`,

    `
    UPDATE biller_brands
       SET domain = 'airtel.com', logo_url = NULL, logo_url_dark = NULL,
           logo_checked_at = NULL, updated_at = now()
     WHERE biller_id = 'Airtel'
       AND domain = 'airtel.com.ng'
       AND logo_ok IS NOT TRUE;
    `,

    `
    UPDATE biller_brands
       SET fg_color = '#111111', updated_at = now()
     WHERE biller_id = '9mobile'
       AND bg_color = '#FF6B00'
       AND fg_color = '#FFFFFF';
    `,

    `
    UPDATE biller_brands
       SET logo_ok = NULL
     WHERE logo_ok IS TRUE
       AND logo_url_dark IS NULL
       AND logo_url LIKE 'https://cdn.brandfetch.io/%';
    `,

    // Glo and T2 have no usable logo at the logo service, so we host their real marks ourselves.
    // An admin's own upload is never overwritten.
    `
    UPDATE biller_brands
       SET custom_logo_url = 'https://pulsepay.com.ng/brand/networks/glo.png',
           custom_logo_url_dark = 'https://pulsepay.com.ng/brand/networks/glo.png', updated_at = now()
     WHERE biller_id = 'Glo' AND custom_logo_url IS NULL;
    `,
    `
    UPDATE biller_brands
       SET custom_logo_url = 'https://pulsepay.com.ng/brand/networks/t2.png',
           custom_logo_url_dark = 'https://pulsepay.com.ng/brand/networks/t2.png', updated_at = now()
     WHERE biller_id = '9mobile' AND custom_logo_url IS NULL;
    `,
  ];
}

export async function runBillerBrandMigration(): Promise<void> {
  for (const sql of billerBrandCommands()) {
    await pool.query(sql);
  }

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
