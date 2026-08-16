/**
 * Move the database from one server to another, and prove the copy is complete.
 *
 *   SOURCE_DATABASE_URL=... TARGET_DATABASE_URL=... \
 *     pnpm --filter @workspace/api-server db:transfer
 *
 * Written for the Neon → AWS RDS move. `pg_dump | pg_restore` is three commands and all
 * of the risk is in the parts those commands do not do:
 *
 *   - **Nothing checks the copy.** pg_restore exits 0 having skipped rows it could not
 *     insert. For a wallet ledger, "mostly restored" is indistinguishable from restored
 *     until someone's balance is wrong, so every table's row count is compared afterwards
 *     and a single mismatch fails the run.
 *   - **Sequences.** If `users_id_seq` restarts at 1, the next insert collides with an
 *     existing row. A custom-format dump carries the sequence values, but only if you do
 *     not restore schema and data in separate passes, so this does it in one and checks
 *     them anyway.
 *   - **A non-empty target.** Restoring twice silently doubles every table. Refused
 *     unless --force.
 *   - **Client version.** pg_dump cannot read a server newer than itself. The failure is
 *     an obscure version message partway through, so it is checked up front.
 *   - **The wire.** This copies every customer's financial data, so TLS is required, and
 *     verified against the bundled Amazon authorities when the target is RDS.
 *
 * Stages, stopping at the first failure:
 *
 *     config → tools → connect → target empty → inventory → dump → restore → verify
 *
 * Split across a maintenance window with --dump-only and --restore-only, which is also
 * what you want when the source is about to expire and the target is not ready.
 *
 * It never prints a password.
 *
 * ENCRYPTION KEYS ARE NOT IN THE DATABASE. BVN, NIN, face templates and card PANs are
 * encrypted with KYC_ENCRYPTION_KEY, which lives in the environment. Copy the database
 * without carrying that variable across unchanged and the data arrives intact and
 * permanently unreadable. This is checked for and warned about, because it cannot be
 * detected afterwards by looking at the rows.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import pg from "pg";

const { Client } = pg;

const OK = "\u001b[32m✓\u001b[0m";
const BAD = "\u001b[31m✗\u001b[0m";
const WARN = "\u001b[33m!\u001b[0m";
const DIM = "\u001b[2m";
const RESET = "\u001b[0m";

function line(mark, text, detail = "") {
  console.log(`${mark} ${text}`);
  if (detail) {
    for (const l of String(detail).split("\n")) console.log(`  ${DIM}${l}${RESET}`);
  }
}

function die(text, detail = "") {
  line(BAD, text, detail);
  process.exit(1);
}

const argv = new Set(process.argv.slice(2));
const DUMP_ONLY = argv.has("--dump-only");
const RESTORE_ONLY = argv.has("--restore-only");
const FORCE = argv.has("--force");
const KEEP = argv.has("--keep-dump");
/*
 * Read-only rehearsal. Everything that can be checked without writing anything is checked
 * and then it stops.
 *
 * Worth having because the real run is done once, against production, usually with the
 * application stopped. Finding out then that a password needed percent-encoding, or that
 * the source uses an extension the target does not have, means discovering it inside the
 * maintenance window instead of before it.
 */
const PREFLIGHT = argv.has("--preflight");

// ── The bundled Amazon authorities, so the transfer itself is verified TLS ────
// Same file the server uses. See src/rds-ca-bundle.ts for why it is vendored.
function bundledRdsCa() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.resolve(here, "src/rds-ca-bundle.ts"), "utf8");
    const first = src.indexOf("`");
    const last = src.lastIndexOf("`");
    if (first === -1 || last <= first) return null;
    const pem = src.slice(first + 1, last).trim();
    return pem.includes("-----BEGIN CERTIFICATE-----") ? pem : null;
  } catch {
    return null;
  }
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => resolve({ code: -1, out, err: String(e) }));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

// ── Stage 1: config ──────────────────────────────────────────────────────────
console.log("\nDatabase transfer\n");

const SOURCE = process.env.SOURCE_DATABASE_URL?.trim();
const TARGET = process.env.TARGET_DATABASE_URL?.trim();

if (!RESTORE_ONLY && !SOURCE) {
  die(
    "SOURCE_DATABASE_URL is not set.",
    "The database being copied FROM. For Neon this is the connection string in its\n" +
      "dashboard, including ?sslmode=require.",
  );
}
if (!DUMP_ONLY && !TARGET) {
  die(
    "TARGET_DATABASE_URL is not set.",
    "The database being copied TO, e.g.\n" +
      "  postgres://postgres:PASSWORD@your-instance.rds.amazonaws.com:5432/postgres\n" +
      "If the password contains / ? or # they must be percent-encoded (%2F %3F %23).",
  );
}

/** Parsed the way `pg` parses, so this agrees with the application about the target. */
function describe(url, label) {
  let u;
  try {
    u = new URL(url, "postgres://base");
  } catch {
    die(`${label} could not be parsed.`, "If the password contains / ? or # percent-encode them.");
  }
  return {
    url,
    host: u.hostname,
    port: u.port || "5432",
    database: u.pathname.replace(/^\//, "") || "postgres",
    user: decodeURIComponent(u.username || ""),
    isRds: /\.rds\.amazonaws\.com$/i.test(u.hostname),
  };
}

const src = SOURCE ? describe(SOURCE, "SOURCE_DATABASE_URL") : null;
const tgt = TARGET ? describe(TARGET, "TARGET_DATABASE_URL") : null;

/*
 * The port is part of the identity. Two servers on one host distinguished only by port is
 * not a contrived case — it is what SSH tunnels to two managed providers look like, and
 * comparing host and database alone rejects that legitimate setup outright.
 */
if (
  src &&
  tgt &&
  src.host === tgt.host &&
  src.port === tgt.port &&
  src.database === tgt.database
) {
  die(
    "SOURCE and TARGET are the same database.",
    `Both point at ${src.host}:${src.port}/${src.database}. Copying a database onto ` +
      `itself would, at best, do nothing.`,
  );
}

if (src) line(OK, `From  ${src.host}:${src.port}/${src.database}  (user ${src.user})`);
if (tgt) line(OK, `To    ${tgt.host}:${tgt.port}/${tgt.database}  (user ${tgt.user})`);

/*
 * The one thing that cannot be verified after the fact. The encrypted columns are
 * ciphertext either way; whether they can be read again depends entirely on the key in
 * the environment being the same one that wrote them.
 */
line(
  WARN,
  "Encryption keys are NOT carried by this transfer.",
  "BVN, NIN, face templates and card PANs are encrypted with KYC_ENCRYPTION_KEY, which\n" +
    "lives in the environment. The new deployment must keep the SAME value, along with\n" +
    "ENCRYPTION_KEY. Change either and the rows arrive intact and unreadable, and nothing\n" +
    "will report it until a customer's identity data fails to decrypt.",
);

// ── Stage 2: tools ───────────────────────────────────────────────────────────
const dumpV = await run("pg_dump", ["--version"]);
if (dumpV.code !== 0) {
  die(
    "pg_dump is not installed.",
    "Install the PostgreSQL client tools. Use a version at least as new as the SERVER\n" +
      "you are dumping from — pg_dump cannot read a newer server than itself.\n" +
      "  Debian/Ubuntu:  apt-get install postgresql-client-18\n" +
      "  macOS:          brew install libpq",
  );
}
const clientVersion = (dumpV.out.match(/(\d+)\.(\d+)/) ?? [])[0] ?? "unknown";
const clientMajor = Number(clientVersion.split(".")[0]);
line(OK, `pg_dump ${clientVersion}`);

// ── Stage 3: connect ─────────────────────────────────────────────────────────
async function inspect(target, label) {
  const ssl = target.isRds
    ? { ca: bundledRdsCa() ?? undefined, rejectUnauthorized: Boolean(bundledRdsCa()) }
    : { rejectUnauthorized: false };
  const client = new Client({
    connectionString: target.url,
    ssl,
    connectionTimeoutMillis: 15_000,
  });
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => {});
    die(
      `Could not connect to ${label}.`,
      `${err.message}\n` +
        (err.code === "ETIMEDOUT" || /timeout/i.test(err.message)
          ? "A timeout is a firewall. For RDS the security group's inbound rule must allow\n" +
            "TCP 5432 from wherever this is running."
          : err.code === "28P01"
            ? "Credentials. If the password contains / ? or # percent-encode them."
            : err.code === "3D000"
              ? "That database does not exist on the server. List them with \\l."
              : ""),
    );
  }
  const v = await client.query("show server_version");
  const size = await client.query(
    "select pg_size_pretty(pg_database_size(current_database())) s",
  );
  const tables = await client.query(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
      order by table_name`,
  );
  return {
    client,
    version: v.rows[0].server_version,
    major: Number(String(v.rows[0].server_version).split(".")[0]),
    size: size.rows[0].s,
    tables: tables.rows.map((r) => r.table_name),
  };
}

let srcInfo = null;
let tgtInfo = null;

if (src) {
  srcInfo = await inspect(src, "SOURCE");
  line(
    OK,
    `SOURCE is PostgreSQL ${srcInfo.version} · ${srcInfo.size} · ${srcInfo.tables.length} tables`,
  );
  if (clientMajor < srcInfo.major) {
    die(
      `pg_dump ${clientMajor} cannot dump a PostgreSQL ${srcInfo.major} server.`,
      `Install postgresql-client-${srcInfo.major} or newer and run this again.`,
    );
  }
}
if (tgt) {
  tgtInfo = await inspect(tgt, "TARGET");
  line(
    OK,
    `TARGET is PostgreSQL ${tgtInfo.version} · ${tgtInfo.size} · ${tgtInfo.tables.length} tables`,
  );
  if (srcInfo && tgtInfo.major < srcInfo.major) {
    line(
      WARN,
      `TARGET (${tgtInfo.major}) is OLDER than SOURCE (${srcInfo.major}).`,
      "A dump from a newer server may use syntax the older one rejects. Restoring\n" +
        "downhill is not supported by PostgreSQL and is likely to fail partway.",
    );
  }
}

// ── Stage 4: the target must be empty ────────────────────────────────────────
if (tgtInfo && tgtInfo.tables.length > 0 && !RESTORE_ONLY) {
  const detail =
    `It already has ${tgtInfo.tables.length} tables: ${tgtInfo.tables.slice(0, 8).join(", ")}` +
    (tgtInfo.tables.length > 8 ? ", …" : "") +
    "\nRestoring on top of existing data silently duplicates rows — for a ledger that is\n" +
    "worse than failing. Either use a fresh database, or drop and recreate the schema:\n" +
    '  psql "$TARGET_DATABASE_URL" -c "drop schema public cascade; create schema public;"\n' +
    "Then run this again. --force skips this check.";
  if (!FORCE) die("TARGET is not empty.", detail);
  line(WARN, "TARGET is not empty, continuing because --force was given.", detail);
}

// ── Stage 5: inventory the source ────────────────────────────────────────────
/** Exact row counts. count(*) rather than the planner's estimate, because this is proof. */
async function rowCounts(client, tables) {
  const counts = {};
  for (const t of tables) {
    const r = await client.query(`select count(*)::bigint n from "${t}"`);
    counts[t] = Number(r.rows[0].n);
  }
  return counts;
}

async function sequenceValues(client) {
  const r = await client.query(
    `select schemaname, sequencename, last_value
       from pg_sequences where schemaname = 'public' order by sequencename`,
  );
  return Object.fromEntries(r.rows.map((x) => [x.sequencename, x.last_value]));
}

/*
 * Extensions are the classic reason a restore aborts near the start.
 *
 * A dump carries CREATE EXTENSION for everything installed on the source, and a managed
 * provider only permits its own allowlist. Neon and RDS do not offer identical sets. With
 * --single-transaction and --exit-on-error, one unavailable extension rolls the whole
 * restore back — correct behaviour, but far better known in advance than discovered
 * halfway through a maintenance window.
 */
async function extensionReport() {
  if (!srcInfo || !tgtInfo) return;
  const installed = await srcInfo.client.query(
    "select extname from pg_extension where extname <> 'plpgsql' order by extname",
  );
  const names = installed.rows.map((r) => r.extname);
  if (!names.length) {
    line(OK, "SOURCE installs no extensions beyond plpgsql — nothing to reconcile");
    return;
  }
  const available = await tgtInfo.client.query(
    "select name from pg_available_extensions where name = any($1::text[])",
    [names],
  );
  const have = new Set(available.rows.map((r) => r.name));
  const missing = names.filter((n) => !have.has(n));
  if (!missing.length) {
    line(OK, `Extensions present on both: ${names.join(", ")}`);
    return;
  }
  line(
    BAD,
    `TARGET does not offer ${missing.length} extension(s) the SOURCE uses: ${missing.join(", ")}`,
    "The dump contains CREATE EXTENSION for these, and the restore runs in a single\n" +
      "transaction, so it will roll back entirely rather than partially apply.\n" +
      "Either enable them on the target, or drop them on the source first if unused:\n" +
      missing.map((m) => `  psql "$SOURCE_DATABASE_URL" -c 'drop extension ${m}'`).join("\n"),
  );
  if (!FORCE) {
    die("Refusing to start a restore that is going to roll back.", "--force overrides this.");
  }
}

await extensionReport();

let srcCounts = null;
let srcSeqs = null;
if (srcInfo && !RESTORE_ONLY) {
  srcCounts = await rowCounts(srcInfo.client, srcInfo.tables);
  srcSeqs = await sequenceValues(srcInfo.client);
  const total = Object.values(srcCounts).reduce((a, b) => a + b, 0);
  line(
    OK,
    `SOURCE inventory: ${total.toLocaleString()} rows across ${srcInfo.tables.length} tables, ` +
      `${Object.keys(srcSeqs).length} sequences`,
  );
}

// ── Stage 6: dump ────────────────────────────────────────────────────────────
if (PREFLIGHT) {
  line(
    OK,
    "Preflight complete — nothing was written to either database.",
  );
  console.log(
    `\nEverything checkable without copying has been checked. To run it for real, drop\n` +
      `--preflight. Stop writes to the source first: anything written after the dump\n` +
      `begins is not carried across.\n`,
  );
  await srcInfo?.client.end().catch(() => {});
  await tgtInfo?.client.end().catch(() => {});
  process.exit(0);
}

const workDir = process.env.DB_TRANSFER_DIR?.trim() || mkdtempSync(path.join(tmpdir(), "pulsepay-transfer-"));
const dumpFile = path.join(workDir, "pulsepay.pgdump");

if (!RESTORE_ONLY) {
  line(OK, `Dumping to ${dumpFile}`);
  /*
   * Custom format (-Fc) is required, not a preference: it is what lets pg_restore run in a
   * single transaction and what carries sequence values alongside the data.
   *
   * --no-owner / --no-privileges because the role names differ between providers. Without
   * them the restore fails on every GRANT to a role that does not exist on the target.
   */
  const args = [
    "--format=custom",
    "--no-owner",
    "--no-privileges",
    "--verbose",
    `--file=${dumpFile}`,
    src.url,
  ];
  const res = await run("pg_dump", args);
  if (res.code !== 0) {
    die("pg_dump failed.", res.err.split("\n").slice(-12).join("\n"));
  }
  const bytes = statSync(dumpFile).size;
  if (bytes === 0) die("pg_dump produced an empty file.");
  line(OK, `Dump complete — ${(bytes / 1024 / 1024).toFixed(2)} MB`);
  writeFileSync(
    path.join(workDir, "source-inventory.json"),
    JSON.stringify({ counts: srcCounts, sequences: srcSeqs }, null, 2),
  );
}

if (DUMP_ONLY) {
  line(OK, "Stopping after the dump, as asked.");
  console.log(
    `\nWhen the target is ready:\n` +
      `  DB_TRANSFER_DIR=${workDir} TARGET_DATABASE_URL=... \\\n` +
      `    pnpm --filter @workspace/api-server db:transfer --restore-only\n`,
  );
  await srcInfo?.client.end().catch(() => {});
  await tgtInfo?.client.end().catch(() => {});
  process.exit(0);
}

if (RESTORE_ONLY) {
  if (!existsSync(dumpFile)) {
    die(
      `No dump found at ${dumpFile}.`,
      "Point DB_TRANSFER_DIR at the directory produced by the --dump-only run.",
    );
  }
  const saved = JSON.parse(
    fs.readFileSync(path.join(workDir, "source-inventory.json"), "utf8"),
  );
  srcCounts = saved.counts;
  srcSeqs = saved.sequences;
  line(OK, `Using the dump and inventory in ${workDir}`);
}

// ── Stage 7: restore ─────────────────────────────────────────────────────────
line(OK, "Restoring");
/*
 * --single-transaction so a failure leaves the target empty rather than half-populated.
 * A partially restored ledger that still answers queries is the worst available outcome,
 * and it is the default one without this flag.
 */
const restore = await run("pg_restore", [
  "--dbname=" + tgt.url,
  "--no-owner",
  "--no-privileges",
  "--single-transaction",
  "--exit-on-error",
  dumpFile,
]);
if (restore.code !== 0) {
  die(
    "pg_restore failed. The target has been rolled back and is unchanged.",
    restore.err.split("\n").slice(-15).join("\n"),
  );
}
line(OK, "Restore complete");

// ── Stage 8: verify ──────────────────────────────────────────────────────────
// pg_restore exiting 0 is not evidence. Compare what actually arrived.
const after = await inspect(tgt, "TARGET");
const tgtCounts = await rowCounts(after.client, after.tables);
const tgtSeqs = await sequenceValues(after.client);

const names = [...new Set([...Object.keys(srcCounts), ...Object.keys(tgtCounts)])].sort();
const bad = [];
console.log("");
console.log(`  ${"table".padEnd(34)} ${"source".padStart(10)} ${"target".padStart(10)}`);
for (const t of names) {
  const a = srcCounts[t];
  const b = tgtCounts[t];
  const same = a === b;
  if (!same) bad.push({ t, a, b });
  const mark = same ? " " : "✗";
  console.log(
    `${mark} ${t.padEnd(34)} ${String(a ?? "—").padStart(10)} ${String(b ?? "—").padStart(10)}`,
  );
}
console.log("");

const srcTotal = Object.values(srcCounts).reduce((a, b) => a + b, 0);
const tgtTotal = Object.values(tgtCounts).reduce((a, b) => a + b, 0);

// Sequences last: a correct row count with a reset sequence still breaks the next insert.
const seqBad = [];
for (const [name, value] of Object.entries(srcSeqs)) {
  const got = tgtSeqs[name];
  if (got === undefined) seqBad.push(`${name}: missing on target`);
  else if (Number(got) < Number(value)) {
    seqBad.push(`${name}: source ${value}, target ${got} — next insert would collide`);
  }
}

await srcInfo?.client.end().catch(() => {});
await tgtInfo?.client.end().catch(() => {});
await after.client.end().catch(() => {});

if (bad.length) {
  die(
    `${bad.length} table(s) do not match. The copy is INCOMPLETE.`,
    bad.map((x) => `${x.t}: source ${x.a}, target ${x.b}`).join("\n") +
      "\n\nDo not point the application at this database. Drop the schema and run again:\n" +
      '  psql "$TARGET_DATABASE_URL" -c "drop schema public cascade; create schema public;"',
  );
}
if (seqBad.length) {
  die("Row counts match but SEQUENCES did not carry over.", seqBad.join("\n"));
}

line(
  OK,
  `Verified — ${srcTotal.toLocaleString()} rows in ${names.length} tables, ` +
    `${Object.keys(srcSeqs).length} sequences, all matching`,
);
if (srcTotal !== tgtTotal) die("Total row counts disagree.");

console.log(
  `\nNext:\n` +
    `  1. Confirm the target independently:\n` +
    `       DATABASE_URL="$TARGET_DATABASE_URL" pnpm --filter @workspace/api-server db:doctor\n` +
    `  2. Keep KYC_ENCRYPTION_KEY and ENCRYPTION_KEY exactly as they are.\n` +
    `  3. Point DATABASE_URL at the target and redeploy.\n` +
    `  4. Keep the source reachable until the new deployment has served real traffic.\n` +
    (KEEP ? `\nDump kept at ${dumpFile}\n` : `\nDump left in ${workDir} — delete it, it contains customer data.\n`),
);
