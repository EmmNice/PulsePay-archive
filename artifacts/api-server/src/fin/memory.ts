import { sql } from "drizzle-orm";
import { db } from "../db.js";
import { ensureFinPlanningSchema } from "./schema.js";
import {
  MEMORY_KINDS,
  MemoryInputError,
  isMemoryKind,
  sanitiseMemoryText,
  type MemoryEntry,
} from "./memoryKinds.js";

export {
  MEMORY_KINDS,
  MAX_TEXT_LENGTH,
  MemoryInputError,
  isMemoryKind,
  sanitiseMemoryText,
  statedMonthlyIncome,
  type MemoryKind,
  type MemoryEntry,
} from "./memoryKinds.js";

export async function getMemory(userId: string): Promise<MemoryEntry[]> {
  await ensureFinPlanningSchema();
  const result = await db.execute(sql`
    SELECT kind, value, updated_at FROM fin_memory WHERE user_id = ${userId}
  `);
  const out: MemoryEntry[] = [];
  for (const row of result.rows as any[]) {
    const kind = String(row.kind);
    if (!isMemoryKind(kind)) continue;
    const spec = MEMORY_KINDS[kind];
    out.push({
      kind,
      label: spec.label,
      value: spec.kind === "amount" ? Number(row.value) : String(row.value),
      updatedAt: new Date(row.updated_at).toISOString(),
    });
  }
  return out;
}

export async function setMemory(
  userId: string,
  kind: string,
  rawValue: unknown,
): Promise<MemoryEntry> {
  if (!isMemoryKind(kind)) {
    throw new MemoryInputError("Fin does not keep that kind of detail");
  }
  const spec = MEMORY_KINDS[kind];

  let stored: string;
  if (spec.kind === "amount") {
    const amount = Number(rawValue);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new MemoryInputError("That needs to be a positive amount");
    }
    if (amount > 1_000_000_000) {
      throw new MemoryInputError("That amount is larger than this account supports");
    }
    stored = amount.toFixed(2);
  } else {
    stored = sanitiseMemoryText(String(rawValue ?? ""));
    if (!stored) throw new MemoryInputError("There was nothing in that Fin can keep");
  }

  await ensureFinPlanningSchema();
  const result = await db.execute<{ updated_at: string }>(sql`
    INSERT INTO fin_memory (user_id, kind, value)
    VALUES (${userId}, ${kind}, ${stored})
    ON CONFLICT (user_id, kind)
      DO UPDATE SET value = ${stored}, updated_at = now()
    RETURNING updated_at
  `);

  return {
    kind,
    label: spec.label,
    value: spec.kind === "amount" ? Number(stored) : stored,
    updatedAt: new Date((result.rows as any[])[0]?.updated_at ?? Date.now()).toISOString(),
  };
}

export async function forgetMemory(userId: string, kind?: string): Promise<number> {
  await ensureFinPlanningSchema();
  if (kind !== undefined) {
    if (!isMemoryKind(kind)) throw new MemoryInputError("Fin does not keep that kind of detail");
    const result = await db.execute<{ id: number }>(sql`
      DELETE FROM fin_memory WHERE user_id = ${userId} AND kind = ${kind} RETURNING id
    `);
    return (result.rows as any[]).length;
  }
  const result = await db.execute<{ id: number }>(sql`
    DELETE FROM fin_memory WHERE user_id = ${userId} RETURNING id
  `);
  return (result.rows as any[]).length;
}
