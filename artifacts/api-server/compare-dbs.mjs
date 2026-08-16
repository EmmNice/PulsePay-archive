/*
 * Independent check of the transfer, not using the transfer's own bookkeeping.
 *
 * Two things the row-count comparison inside db-transfer cannot tell us:
 *
 *   1. Whether the MONEY is identical. Row counts matching is necessary, not sufficient —
 *      a numeric column arriving truncated would keep the count and change the balance.
 *   2. Whether the source took WRITES while the transfer ran. The application is live, so
 *      anything written after the dump began is not in the copy. If the source total has
 *      moved since, the transfer has to be redone.
 */
import pg from "pg";
const { Client } = pg;

async function figures(url, label) {
  const c = new Client({
    connectionString: url,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 20000,
  });
  await c.connect();
  const one = async (sql) => (await c.query(sql)).rows[0];

  const tables = (
    await c.query(
      `select table_name from information_schema.tables
        where table_schema='public' and table_type='BASE TABLE' order by table_name`,
    )
  ).rows.map((r) => r.table_name);

  let rows = 0;
  for (const t of tables) {
    rows += Number((await one(`select count(*)::bigint n from "${t}"`)).n);
  }

  const money = {};
  for (const [name, sql] of [
    ["wallets.balance", "select coalesce(sum(balance),0)::text v from wallets"],
    ["transactions.amount", "select coalesce(sum(amount),0)::text v from transactions"],
    ["platform_revenue", "select coalesce(sum(amount),0)::text v from platform_revenue"],
    ["users", "select count(*)::text v from users"],
    ["virtual_cards", "select count(*)::text v from virtual_cards"],
  ]) {
    try {
      money[name] = (await one(sql)).v;
    } catch (e) {
      money[name] = `(n/a: ${e.code ?? e.message})`;
    }
  }

  // Ciphertext must survive byte-for-byte, or it will not decrypt with the same key.
  let enc = "(none present)";
  try {
    const r = await one(
      `select count(*)::text n, coalesce(md5(string_agg(bvn_encrypted, '' order by id)),'-') h
         from users where bvn_encrypted is not null`,
    );
    enc = `${r.n} rows, md5=${r.h.slice(0, 16)}`;
  } catch (e) {
    enc = `(n/a: ${e.code ?? e.message})`;
  }

  await c.end();
  return { label, tables: tables.length, rows, money, enc };
}

const a = await figures(process.env.SOURCE, "NEON (source)");
const b = await figures(process.env.TARGET, "RDS  (target)");

const pad = (s, n) => String(s).padEnd(n);
console.log(`${pad("", 24)} ${pad(a.label, 26)} ${pad(b.label, 26)} match`);
const cmp = (name, x, y) =>
  console.log(
    `${pad(name, 24)} ${pad(x, 26)} ${pad(y, 26)} ${String(x) === String(y) ? "yes" : "NO  <<<<"}`,
  );

cmp("tables", a.tables, b.tables);
cmp("total rows", a.rows, b.rows);
for (const k of Object.keys(a.money)) cmp(k, a.money[k], b.money[k]);
cmp("encrypted BVN digest", a.enc, b.enc);

const same =
  a.tables === b.tables &&
  a.rows === b.rows &&
  a.enc === b.enc &&
  Object.keys(a.money).every((k) => String(a.money[k]) === String(b.money[k]));

console.log(`\n${same ? "IDENTICAL" : "MISMATCH — do not cut over"}`);
process.exit(same ? 0 : 1);
