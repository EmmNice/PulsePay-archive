import { pool } from "../db.js";
import { generateDocToken } from "../kyc.js";

/**
 * The two pictures a USD card needs and the naira card does not: a photo of the customer's ID
 * and a passport photograph. Swerv's FULL KYC takes them as URLs it downloads, so they are kept in
 * document storage and handed over as signed links that expire.
 */
export const CREATE_CARD_USD_DOCUMENTS_SQL = `
  CREATE TABLE IF NOT EXISTS card_usd_documents (
    user_id VARCHAR PRIMARY KEY REFERENCES users(id),
    document_key TEXT NOT NULL,
    passport_key TEXT NOT NULL,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`;

export async function runCardUsdDocumentsMigration(): Promise<void> {
  await pool.query(CREATE_CARD_USD_DOCUMENTS_SQL);
  console.log("[Migration] card_usd_documents ready");
}

/** How long Swerv has to download a picture after we send the link. */
export const USD_DOC_LINK_TTL_SECONDS = 24 * 60 * 60;

export interface UsdDocuments { documentKey: string; passportKey: string; submittedAt: string }

export async function usdDocumentsFor(userId: string): Promise<UsdDocuments | null> {
  try {
    const { rows } = await pool.query(
      `SELECT document_key, passport_key, submitted_at FROM card_usd_documents WHERE user_id = $1`,
      [userId],
    );
    const r = rows[0];
    return r ? { documentKey: r.document_key, passportKey: r.passport_key, submittedAt: new Date(r.submitted_at).toISOString() } : null;
  } catch {
    // Before the migration has run there are no documents, which is the same answer.
    return null;
  }
}

export async function saveUsdDocuments(userId: string, documentKey: string, passportKey: string): Promise<void> {
  await pool.query(
    `INSERT INTO card_usd_documents (user_id, document_key, passport_key, submitted_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (user_id) DO UPDATE SET document_key = EXCLUDED.document_key, passport_key = EXCLUDED.passport_key, submitted_at = now()`,
    [userId, documentKey, passportKey],
  );
}

function publicApiBase(): string {
  return (process.env.APP_URL?.trim() || "https://pulsepay.com.ng").replace(/\/$/, "");
}

/** Signed, expiring links Swerv can download the two pictures from. */
export function usdDocumentLinks(userId: string, docs: UsdDocuments): { documentImageUrl: string; passportPhotoUrl: string } {
  const link = (key: string) =>
    `${publicApiBase()}/api/cards/usd-documents/${generateDocToken(userId, key, USD_DOC_LINK_TTL_SECONDS)}`;
  return { documentImageUrl: link(docs.documentKey), passportPhotoUrl: link(docs.passportKey) };
}
