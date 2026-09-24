import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";

function isSerial(sqlType: string): boolean {
  return /serial/i.test(sqlType);
}

function renderDefault(col: any): string {
  if (!col.hasDefault) return "";
  const d = col.default;
  if (typeof d === "string") return ` DEFAULT '${d.replace(/'/g, "''")}'`;
  if (typeof d === "number" || typeof d === "boolean") return ` DEFAULT ${d}`;
  if (/timestamp|date/i.test(col.getSQLType())) return " DEFAULT now()";
  return "";
}

export function createTableSql(table: PgTable): string {
  const cfg = getTableConfig(table);

  const columns = cfg.columns.map((col: any) => {
    const type = col.getSQLType();
    let sql = `"${col.name}" ${type}`;
    if (col.primary) sql += " PRIMARY KEY";
    else if (col.notNull) sql += " NOT NULL";
    if (col.isUnique && !col.primary) sql += " UNIQUE";
    if (!isSerial(type)) sql += renderDefault(col);
    return sql;
  });

  for (const pk of cfg.primaryKeys ?? []) {
    columns.push(`PRIMARY KEY (${pk.columns.map((c: any) => `"${c.name}"`).join(", ")})`);
  }
  for (const uq of cfg.uniqueConstraints ?? []) {
    columns.push(`UNIQUE (${uq.columns.map((c: any) => `"${c.name}"`).join(", ")})`);
  }

  const statements = [`CREATE TABLE "${cfg.name}" (${columns.join(", ")});`];

  for (const idx of cfg.indexes ?? []) {
    const c = (idx as any).config;
    if (!c?.unique || c.where) continue;
    const cols = (c.columns ?? [])
      .map((col: any) => (col?.name ? `"${col.name}"` : null))
      .filter(Boolean);
    if (cols.length !== (c.columns ?? []).length || cols.length === 0) continue;
    statements.push(
      `CREATE UNIQUE INDEX "${c.name}" ON "${cfg.name}" (${cols.join(", ")});`,
    );
  }

  return statements.join("\n");
}

export function createTablesSql(...tables: PgTable[]): string {
  return tables.map(createTableSql).join("\n");
}

export function dropTablesSql(...tables: PgTable[]): string {
  return tables
    .map((t) => `DROP TABLE IF EXISTS "${getTableConfig(t).name}" CASCADE;`)
    .join("\n");
}
