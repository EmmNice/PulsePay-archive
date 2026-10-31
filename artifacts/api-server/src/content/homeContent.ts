import crypto from "crypto";

import type { Express, NextFunction, Request, Response } from "express";

/*
 * "The Latest": the swipeable cards under the home screen's promo banner (the Kuda pattern: an
 * image, a headline, one line, a tap-through). Posted from the staff console.
 *
 * Separate from `app_banners` on purpose. A banner is ONE promo card at a time ("activate" switches
 * the others off); The Latest is an ordered, scheduled list. Folding both into one table would mean
 * every banner query learning to ignore half its rows.
 *
 * Images are stored in the document bucket under `marketing/` and served by
 * GET /api/content/images/:id with a long public cache, instead of base64 inside the row (which made
 * every home-screen load carry the full image bytes in JSON).
 */

export const CONTENT_IMAGE_MAX_BYTES = 2_500_000;
export const CONTENT_TITLE_MAX = 80;
export const CONTENT_BODY_MAX = 200;
export const CONTENT_MAX_LIVE = 12;

export type CtaType = "none" | "screen" | "url";

export interface LatestItem {
  id: number;
  title: string;
  body: string;
  imageId: string | null;
  imageUrl: string | null;
  bgColor: string;
  textColor: string;
  ctaType: CtaType;
  ctaText: string | null;
  ctaDestination: string | null;
  ctaUrl: string | null;
  sortOrder: number;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export function homeContentTableCommands(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS marketing_images (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       storage_key text NOT NULL,
       content_type text NOT NULL,
       bytes integer NOT NULL,
       width integer,
       height integer,
       created_by text,
       created_at timestamp NOT NULL DEFAULT now()
     );`,
    `CREATE TABLE IF NOT EXISTS home_content_items (
       id serial PRIMARY KEY,
       kind text NOT NULL DEFAULT 'latest',
       title text NOT NULL,
       body text NOT NULL DEFAULT '',
       image_id uuid REFERENCES marketing_images(id),
       bg_color text NOT NULL DEFAULT '#111827',
       text_color text NOT NULL DEFAULT '#ffffff',
       cta_type text NOT NULL DEFAULT 'none',
       cta_text text,
       cta_destination text,
       cta_url text,
       sort_order integer NOT NULL DEFAULT 0,
       starts_at timestamptz,
       ends_at timestamptz,
       is_active boolean NOT NULL DEFAULT true,
       created_by text,
       updated_by text,
       created_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now()
     );`,
    `CREATE INDEX IF NOT EXISTS home_content_items_live_idx ON home_content_items (kind, is_active, sort_order);`,
  ];
}

// ── validation ───────────────────────────────────────────────────────────────

const HEX_COLOUR = /^#[0-9a-fA-F]{6}$/;

export interface ContentInput {
  title: string;
  body: string;
  imageId: string | null;
  bgColor: string;
  textColor: string;
  ctaType: CtaType;
  ctaText: string | null;
  ctaDestination: string | null;
  ctaUrl: string | null;
  startsAt: Date | null;
  endsAt: Date | null;
  isActive: boolean;
}

function optDate(v: unknown): Date | null | "invalid" {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? "invalid" : d;
}

/**
 * Checks one item. `destinations` is the list of in-app screens a tap may open (the same registry
 * the banners use), so content can never point at a screen the app does not have.
 */
export function readContentInput(
  raw: any,
  destinations: readonly string[],
): { ok: true; value: ContentInput } | { ok: false; message: string } {
  const title = String(raw?.title ?? "").trim();
  const body = String(raw?.body ?? "").trim();
  if (!title) return { ok: false, message: "A headline is required." };
  if (title.length > CONTENT_TITLE_MAX) return { ok: false, message: `Keep the headline under ${CONTENT_TITLE_MAX} characters.` };
  if (body.length > CONTENT_BODY_MAX) return { ok: false, message: `Keep the text under ${CONTENT_BODY_MAX} characters.` };

  const imageId = raw?.imageId ? String(raw.imageId) : null;
  if (imageId && !/^[0-9a-f-]{36}$/i.test(imageId)) return { ok: false, message: "Unknown image." };

  const bgColor = String(raw?.bgColor ?? "#111827");
  const textColor = String(raw?.textColor ?? "#ffffff");
  if (!HEX_COLOUR.test(bgColor) || !HEX_COLOUR.test(textColor)) return { ok: false, message: "Colours must be #RRGGBB." };

  const ctaType = (raw?.ctaType ?? "none") as CtaType;
  if (!["none", "screen", "url"].includes(ctaType)) return { ok: false, message: "Unknown tap action." };
  let ctaDestination: string | null = null;
  let ctaUrl: string | null = null;
  const ctaText = raw?.ctaText ? String(raw.ctaText).trim().slice(0, 30) : null;
  if (ctaType === "screen") {
    ctaDestination = String(raw?.ctaDestination ?? "");
    if (!destinations.includes(ctaDestination)) return { ok: false, message: "Choose a screen in the app for the tap to open." };
  } else if (ctaType === "url") {
    ctaUrl = String(raw?.ctaUrl ?? "").trim();
    let u: URL;
    try {
      u = new URL(ctaUrl);
    } catch {
      return { ok: false, message: "Enter a full https:// link." };
    }
    if (u.protocol !== "https:") return { ok: false, message: "Links must start with https://." };
  }

  const startsAt = optDate(raw?.startsAt);
  const endsAt = optDate(raw?.endsAt);
  if (startsAt === "invalid" || endsAt === "invalid") return { ok: false, message: "Invalid date." };
  if (startsAt && endsAt && endsAt <= startsAt) return { ok: false, message: "The end must be after the start." };

  return {
    ok: true,
    value: {
      title,
      body,
      imageId,
      bgColor,
      textColor,
      ctaType,
      ctaText,
      ctaDestination,
      ctaUrl,
      startsAt,
      endsAt,
      isActive: raw?.isActive === undefined ? true : raw.isActive === true,
    },
  };
}

/** What the image bytes really are, from their first bytes — never from the name or the claimed type. */
export function sniffImage(buf: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

export function decodeImageDataUrl(dataUrl: unknown):
  | { ok: true; body: Buffer; contentType: "image/jpeg" | "image/png" | "image/webp" }
  | { ok: false; status: number; message: string } {
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ""));
  if (!m) return { ok: false, status: 400, message: "Choose a PNG, JPEG or WebP image." };
  const body = Buffer.from(m[2], "base64");
  if (body.length > CONTENT_IMAGE_MAX_BYTES) return { ok: false, status: 413, message: "That image is too large (2.5 MB maximum)." };
  const contentType = sniffImage(body);
  if (!contentType) return { ok: false, status: 400, message: "That file is not a valid image." };
  return { ok: true, body, contentType };
}

/** Live = active and inside its schedule window, as of `now`. */
export function isLive(item: Pick<LatestItem, "isActive" | "startsAt" | "endsAt">, now: Date): boolean {
  if (!item.isActive) return false;
  if (item.startsAt && new Date(item.startsAt) > now) return false;
  if (item.endsAt && new Date(item.endsAt) <= now) return false;
  return true;
}

// ── persistence ──────────────────────────────────────────────────────────────

export interface ContentDb {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export interface ContentImageStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: Buffer; contentType: string } | null>;
}

function toItem(r: any): LatestItem {
  const iso = (v: any) => (v ? new Date(v).toISOString() : null);
  return {
    id: Number(r.id),
    title: r.title,
    body: r.body ?? "",
    imageId: r.image_id ?? null,
    imageUrl: r.image_id ? `/api/content/images/${r.image_id}` : null,
    bgColor: r.bg_color,
    textColor: r.text_color,
    ctaType: r.cta_type,
    ctaText: r.cta_text ?? null,
    ctaDestination: r.cta_destination ?? null,
    ctaUrl: r.cta_url ?? null,
    sortOrder: Number(r.sort_order ?? 0),
    startsAt: iso(r.starts_at),
    endsAt: iso(r.ends_at),
    isActive: !!r.is_active,
    createdBy: r.created_by ?? null,
    updatedBy: r.updated_by ?? null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export function createHomeContentRepo(db: ContentDb) {
  return {
    async listAll(): Promise<LatestItem[]> {
      const { rows } = await db.query(`SELECT * FROM home_content_items WHERE kind = 'latest' ORDER BY sort_order, id`);
      return rows.map(toItem);
    },
    async listLive(now: Date): Promise<LatestItem[]> {
      const { rows } = await db.query(
        `SELECT * FROM home_content_items
          WHERE kind = 'latest' AND is_active
            AND (starts_at IS NULL OR starts_at <= $1)
            AND (ends_at IS NULL OR ends_at > $1)
          ORDER BY sort_order, id
          LIMIT ${CONTENT_MAX_LIVE}`,
        [now.toISOString()],
      );
      return rows.map(toItem);
    },
    async create(v: ContentInput, by: string): Promise<LatestItem> {
      const { rows } = await db.query(
        `INSERT INTO home_content_items
           (kind, title, body, image_id, bg_color, text_color, cta_type, cta_text, cta_destination, cta_url,
            sort_order, starts_at, ends_at, is_active, created_by, updated_by)
         VALUES ('latest', $1, $2, $3, $4, $5, $6, $7, $8, $9,
            COALESCE((SELECT max(sort_order) + 1 FROM home_content_items WHERE kind = 'latest'), 0),
            $10, $11, $12, $13, $13)
         RETURNING *`,
        [v.title, v.body, v.imageId, v.bgColor, v.textColor, v.ctaType, v.ctaText, v.ctaDestination, v.ctaUrl,
          v.startsAt?.toISOString() ?? null, v.endsAt?.toISOString() ?? null, v.isActive, by],
      );
      return toItem(rows[0]);
    },
    async update(id: number, v: ContentInput, by: string): Promise<LatestItem | null> {
      const { rows } = await db.query(
        `UPDATE home_content_items SET title = $2, body = $3, image_id = $4, bg_color = $5, text_color = $6,
           cta_type = $7, cta_text = $8, cta_destination = $9, cta_url = $10, starts_at = $11, ends_at = $12,
           is_active = $13, updated_by = $14, updated_at = now()
         WHERE id = $1 AND kind = 'latest' RETURNING *`,
        [id, v.title, v.body, v.imageId, v.bgColor, v.textColor, v.ctaType, v.ctaText, v.ctaDestination, v.ctaUrl,
          v.startsAt?.toISOString() ?? null, v.endsAt?.toISOString() ?? null, v.isActive, by],
      );
      return rows[0] ? toItem(rows[0]) : null;
    },
    async remove(id: number): Promise<boolean> {
      const { rows } = await db.query(`DELETE FROM home_content_items WHERE id = $1 AND kind = 'latest' RETURNING id`, [id]);
      return rows.length === 1;
    },
    async reorder(ids: number[], by: string): Promise<void> {
      for (let i = 0; i < ids.length; i += 1) {
        await db.query(`UPDATE home_content_items SET sort_order = $2, updated_by = $3, updated_at = now() WHERE id = $1 AND kind = 'latest'`, [ids[i], i, by]);
      }
    },
    async imageExists(id: string): Promise<boolean> {
      const { rows } = await db.query(`SELECT 1 FROM marketing_images WHERE id = $1`, [id]);
      return rows.length === 1;
    },
    async saveImage(key: string, contentType: string, bytes: number, by: string): Promise<string> {
      const { rows } = await db.query(
        `INSERT INTO marketing_images (storage_key, content_type, bytes, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
        [key, contentType, bytes, by],
      );
      return String(rows[0].id);
    },
    async imageRow(id: string): Promise<{ storageKey: string; contentType: string } | null> {
      const { rows } = await db.query(`SELECT storage_key, content_type FROM marketing_images WHERE id = $1`, [id]);
      return rows[0] ? { storageKey: rows[0].storage_key, contentType: rows[0].content_type } : null;
    },
  };
}

export type HomeContentRepo = ReturnType<typeof createHomeContentRepo>;

// ── routes ───────────────────────────────────────────────────────────────────

type Mw = (req: any, res: any, next: NextFunction) => unknown;

export function registerHomeContentRoutes(
  app: Express,
  deps: {
    repo: HomeContentRepo;
    images: ContentImageStore;
    destinations: () => readonly string[];
    requireContentAdmin: Mw[];
    actor: (req: Request) => string;
    audit: (req: Request, action: string, targetId: string, details?: Record<string, unknown>) => Promise<void>;
    now?: () => Date;
  },
): void {
  const now = deps.now ?? (() => new Date());
  const fail = (res: Response, e: any, what: string) => {
    console.error(`[HomeContent] ${what}: ${e?.message ?? e}`);
    if (!res.headersSent) res.status(500).json({ message: `Could not ${what}.` });
  };

  // Customer side: what is live right now. Public (the home screen loads it before anything else).
  app.get("/api/content/latest", async (_req, res) => {
    try {
      const items = await deps.repo.listLive(now());
      res.setHeader("Cache-Control", "public, max-age=60, s-maxage=60, stale-while-revalidate=300");
      res.json({
        items: items.map(({ createdBy, updatedBy, createdAt, updatedAt, isActive, ...pub }) => pub),
      });
    } catch (e) {
      // The home screen must still load if this table is unreachable.
      console.error(`[HomeContent] live list failed: ${(e as any)?.message}`);
      res.setHeader("Cache-Control", "no-store");
      res.json({ items: [] });
    }
  });

  app.get("/api/content/images/:id", async (req, res) => {
    try {
      const id = String(req.params.id);
      if (!/^[0-9a-f-]{36}$/i.test(id)) { res.status(404).end(); return; }
      const row = await deps.repo.imageRow(id);
      if (!row) { res.status(404).end(); return; }
      const obj = await deps.images.get(row.storageKey);
      if (!obj) { res.status(404).end(); return; }
      // An image id is never reused and its bytes never change, so it can be cached for good.
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("Content-Type", row.contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'");
      res.end(obj.body);
    } catch (e) {
      fail(res, e, "load that image");
    }
  });

  // Staff console.
  app.get("/api/admin/content/latest", ...deps.requireContentAdmin, async (_req: any, res: any) => {
    try {
      const items = await deps.repo.listAll();
      const at = now();
      res.json({ items: items.map((i) => ({ ...i, live: isLive(i, at) })), maxLive: CONTENT_MAX_LIVE });
    } catch (e) {
      fail(res, e, "load the content");
    }
  });

  app.post("/api/admin/content/images", ...deps.requireContentAdmin, async (req: any, res: any) => {
    try {
      const img = decodeImageDataUrl(req.body?.dataUrl);
      if (!img.ok) { res.status(img.status).json({ message: img.message }); return; }
      const ext = img.contentType === "image/png" ? "png" : img.contentType === "image/webp" ? "webp" : "jpg";
      const key = `marketing/${crypto.randomUUID()}.${ext}`;
      await deps.images.put(key, img.body, img.contentType);
      const id = await deps.repo.saveImage(key, img.contentType, img.body.length, deps.actor(req));
      await deps.audit(req, "CONTENT_IMAGE_UPLOAD", id, { bytes: img.body.length, contentType: img.contentType });
      res.status(201).json({ id, url: `/api/content/images/${id}` });
    } catch (e) {
      fail(res, e, "upload that image");
    }
  });

  app.post("/api/admin/content/latest", ...deps.requireContentAdmin, async (req: any, res: any) => {
    try {
      const r = readContentInput(req.body, deps.destinations());
      if (!r.ok) { res.status(400).json({ message: r.message }); return; }
      if (r.value.imageId && !(await deps.repo.imageExists(r.value.imageId))) { res.status(400).json({ message: "Upload the image again." }); return; }
      const item = await deps.repo.create(r.value, deps.actor(req));
      await deps.audit(req, "CONTENT_LATEST_CREATE", String(item.id), { title: item.title, isActive: item.isActive, startsAt: item.startsAt, endsAt: item.endsAt });
      res.status(201).json(item);
    } catch (e) {
      fail(res, e, "save that card");
    }
  });

  app.patch("/api/admin/content/latest/:id", ...deps.requireContentAdmin, async (req: any, res: any) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid id." }); return; }
      const r = readContentInput(req.body, deps.destinations());
      if (!r.ok) { res.status(400).json({ message: r.message }); return; }
      if (r.value.imageId && !(await deps.repo.imageExists(r.value.imageId))) { res.status(400).json({ message: "Upload the image again." }); return; }
      const item = await deps.repo.update(id, r.value, deps.actor(req));
      if (!item) { res.status(404).json({ message: "Not found." }); return; }
      await deps.audit(req, "CONTENT_LATEST_UPDATE", String(id), { title: item.title, isActive: item.isActive, startsAt: item.startsAt, endsAt: item.endsAt });
      res.json(item);
    } catch (e) {
      fail(res, e, "update that card");
    }
  });

  app.delete("/api/admin/content/latest/:id", ...deps.requireContentAdmin, async (req: any, res: any) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ message: "Invalid id." }); return; }
      if (!(await deps.repo.remove(id))) { res.status(404).json({ message: "Not found." }); return; }
      await deps.audit(req, "CONTENT_LATEST_DELETE", String(id));
      res.json({ ok: true });
    } catch (e) {
      fail(res, e, "delete that card");
    }
  });

  app.post("/api/admin/content/latest/reorder", ...deps.requireContentAdmin, async (req: any, res: any) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : [];
      if (ids.length === 0 || ids.length > 100 || ids.some((n: number) => !Number.isInteger(n) || n <= 0) || new Set(ids).size !== ids.length) {
        res.status(400).json({ message: "Send the cards in their new order." });
        return;
      }
      await deps.repo.reorder(ids, deps.actor(req));
      await deps.audit(req, "CONTENT_LATEST_REORDER", "latest", { ids });
      res.json({ ok: true });
    } catch (e) {
      fail(res, e, "reorder the cards");
    }
  });
}
