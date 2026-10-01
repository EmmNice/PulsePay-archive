/*
 * Profile photos of the PulsePay customers someone has already sent money to.
 *
 * Shown on the send screen so a repeat recipient is recognised at a glance, the way other Nigerian
 * banking apps do it. Deliberately narrow:
 *
 *  - Only for recipients in the caller's OWN saved PulsePay beneficiaries — people they have
 *    actually paid. Typing an account number for the first time reveals a name (as before), never
 *    a face.
 *  - The photo is looked up by the recipient's CURRENT active wallet, so a removed or changed photo
 *    is reflected immediately, and an account number that no longer maps to exactly one active
 *    customer shows nothing.
 *  - Only an uploaded image (data:image/jpeg|png|webp) or a generated PulsePay avatar (dicebear)
 *    is ever returned — never an arbitrary URL — and oversized images are skipped, so this cannot
 *    be used to make a phone fetch something, or to send it megabytes.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { savedBeneficiaries, users, virtualAccounts } from "@workspace/db";
import { db } from "../db.js";

/** About 1.1 MB of image. A cropped profile photo at the app's upload quality is far smaller. */
export const MAX_PHOTO_CHARS = 1_500_000;
export const MAX_RECIPIENTS = 20;

const DATA_IMAGE = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/;

/** The stored value if it is safe to hand to another customer's phone, otherwise null. */
export function shareablePhoto(value: string | null | undefined): string | null {
  const v = String(value ?? "").trim();
  if (!v || v.length > MAX_PHOTO_CHARS) return null;
  if (DATA_IMAGE.test(v)) return v;
  if (/^https:\/\/api\.dicebear\.com\/[A-Za-z0-9._~\-/?=&%]+$/.test(v)) return v;
  return null;
}

/** account number → photo, for the caller's saved PulsePay recipients that have one. */
export async function photosForSavedRecipients(callerId: string): Promise<Record<string, string>> {
  const saved = await db
    .select({ accountNumber: savedBeneficiaries.accountNumber })
    .from(savedBeneficiaries)
    .where(and(eq(savedBeneficiaries.userId, callerId), eq(savedBeneficiaries.transferType, "internal")))
    .orderBy(desc(savedBeneficiaries.lastUsedAt))
    .limit(MAX_RECIPIENTS);
  const numbers = [...new Set(saved.map((s) => s.accountNumber).filter((n) => /^\d{10}$/.test(n)))];
  if (!numbers.length) return {};

  const owners = await db
    .select({
      accountNumber: virtualAccounts.accountNumber,
      userId: users.id,
      photo: users.profileImageUrl,
      suspended: users.isSuspended,
    })
    .from(virtualAccounts)
    .innerJoin(users, eq(users.id, virtualAccounts.userId))
    .where(and(inArray(virtualAccounts.accountNumber, numbers), eq(virtualAccounts.isActive, true)));

  const byNumber = new Map<string, typeof owners>();
  for (const o of owners) byNumber.set(o.accountNumber, [...(byNumber.get(o.accountNumber) ?? []), o]);

  const out: Record<string, string> = {};
  for (const [number, rows] of byNumber) {
    const ids = new Set(rows.map((r) => r.userId));
    if (ids.size !== 1) continue; // ambiguous: show nothing rather than the wrong face
    const owner = rows[0]!;
    if (owner.userId === callerId || owner.suspended) continue;
    const photo = shareablePhoto(owner.photo);
    if (photo) out[number] = photo;
  }
  return out;
}
