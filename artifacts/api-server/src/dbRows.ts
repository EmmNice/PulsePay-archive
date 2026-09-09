/**
 * What a raw query returned, as rows.
 *
 * Deliberately in its own module with NO import of `./db`: db.ts constructs a
 * connection pool at import time and throws without `DATABASE_URL`, so logic living
 * there cannot be unit-tested. This is the same extraction as
 * `cards/issuerLedgerMatch.ts` and `inbound/psbLedgerEntry.ts`, and it exists for the
 * same reason — the rule this encodes is worth a test, and a test needs to be able to
 * import it.
 *
 * The rule: `drizzle-orm/node-postgres`'s `execute()` resolves to a pg `QueryResult`
 * (`{ command, rowCount, oid, rows, fields }`), NOT an array. Twenty call sites
 * treated it as one — `const [row] = await db.execute(…)` and `rows.map(…)` — and
 * every one of them threw on every request:
 *
 *     TypeError: (intermediate value) is not iterable
 *     TypeError: rows.map is not a function
 *
 * Other drivers (neon-http, and drizzle's mysql/sqlite sessions) DO return a bare
 * array, which is why `Array.isArray` is honoured first rather than assuming pg: a
 * driver swap is exactly the change that would otherwise reintroduce this in the
 * opposite direction, and it would present as every admin list silently going empty.
 */
export function rowsOf<T = Record<string, any>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}
