/*
 * Profile photos of PulsePay customers the caller has already paid, shown on the send screen.
 *
 * Only for the caller's own saved PulsePay beneficiaries; a first-time account number reveals a
 * name, never a face. Looked up by the recipient's current active wallet, so changes show at once
 * and an ambiguous account number shows nothing. Only uploaded images (data:image/jpeg|png|webp) or
 * PulsePay dicebear avatars are returned, never an arbitrary URL, and oversized images are skipped.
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
