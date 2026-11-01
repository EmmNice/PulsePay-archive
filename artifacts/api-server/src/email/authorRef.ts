import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db } from "../db.js";

/**
 * `created_by` on broadcasts and campaigns references users(id), but staff console accounts live in
 * staff_accounts and usually have no users row, so their id fails the insert. Keep the reference
 * only when it points at a real row; the author is still recorded in `created_by_email`.
 */
export async function usersRowIdOrNull(id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  try {
    const [row] = await db.select({ id: users.id }).from(users).where(eq(users.id, id));
    return row?.id ?? null;
  } catch {
    return null;
  }
}
