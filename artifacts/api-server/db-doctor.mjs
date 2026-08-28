#!/usr/bin/env node
/**
 * Diagnose a database connection, stage by stage, and say what to fix.
 *
 * Written after a provider migration (Neon → AWS RDS) turned every deployment into a
 * failure with no readable explanation. The startup sequence is fail-closed on purpose:
 * if the schema migrations cannot run, the process exits before `/api/health` is
 * registered, the platform's healthcheck fails, and the previous container keeps
 * serving. Nothing is down, nothing alerts, and merged work silently stops shipping.
 *
 * The trouble is that a connection problem and a schema problem produce the SAME
 * symptom — a cascade of migration errors — and the fix for each is completely
 * different. One is a security group, the other is a migration run. This walks the
 * stages in order and stops at the first one that fails, so the answer is unambiguous:
 *
 *     config → DNS → TCP → TLS → auth → schema → capacity
 *
 * Run it from anywhere that has the connection string:
 *
 *     pnpm --filter @workspace/api-server db:doctor
 *
 * Run it INSIDE the deployment (Railway one-off command, `fly ssh`, an ECS exec) when
 * you need to know whether the network path from the app itself works. Reachability from
 * a laptop proves nothing about reachability from the container, and with a managed
 * database that is usually the whole question.
 *
 * It never prints the password.
 */
import net from "node:net";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;

/**
 * The same trust anchors the server uses, read out of the vendored module.
 *
 * This tool has to reach the same verdict as the application — a doctor that disagrees
 * with the patient is worse than no doctor. It cannot import the TypeScript module
 * directly, so it reads the generated file, whose shape is fixed by
 * `scripts/update-rds-ca-bundle.mjs`. Returns null if that ever stops being true, which
 * degrades this to the unverified probe rather than crashing the diagnostic.
 */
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

/** Mirrors `normaliseCaPem` in src/dbConfig.ts — see that function for why each case. */
function normaliseCaPem(raw) {
  let value = (raw ?? "").trim();
  if (!value) return null;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (!value.includes("\n") && /\\n/.test(value)) {
    value = value.replace(/\\r\\n|\\n/g, "\n").trim();
  }
  if (!value.includes("-----BEGIN") && /^[A-Za-z0-9+/=\s]+$/.test(value)) {
    try {
      const decoded = Buffer.from(value.replace(/\s+/g, ""), "base64").toString("utf8");
      if (decoded.includes("-----BEGIN CERTIFICATE-----")) value = decoded.trim();
    } catch {
      /* reported as unusable below */
    }
  }
  const begins = (value.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
  const ends = (value.match(/-----END CERTIFICATE-----/g) ?? []).length;
  if (begins === 0 || begins !== ends) return null;
  return value;
}

const OK = "\u001b[32m✓\u001b[0m";
const BAD = "\u001b[31m✗\u001b[0m";
const WARN = "\u001b[33m!\u001b[0m";

let failed = false;

function line(mark, text, detail = "") {
  console.log(`  ${mark} ${text}${detail ? `\n      ${detail}` : ""}`);
}

function fatal(text, remedy) {
  failed = true;
  line(BAD, text);
  console.log(`\n  What to do:\n${remedy.split("\n").map((l) => `    ${l}`).join("\n")}\n`);
}

// ── Stage 1: configuration ───────────────────────────────────────────────────
const primary = process.env.PRIMARY_DATABASE_URL?.trim();
const fallback = process.env.DATABASE_URL?.trim();
const raw = primary || fallback;
const source = primary ? "PRIMARY_DATABASE_URL" : "DATABASE_URL";

console.log("\nDatabase doctor\n");

if (!raw) {
  fatal(
    "No connection string. Neither DATABASE_URL nor PRIMARY_DATABASE_URL is set.",
    "Set DATABASE_URL to your PostgreSQL connection string, for example:\n" +
      "  postgres://USER:PASSWORD@your-instance.eu-west-1.rds.amazonaws.com:5432/pulsepay",
  );
  process.exit(1);
}

/*
 * Parse exactly the way pg does.
 *
 * `pg-connection-string` calls `new URL(str, 'postgres://base')`. The base is not
 * cosmetic: a string can parse WITH it and throw without, so checking any other way
 * risks this tool disagreeing with the library that actually opens the connection —
 * which would be worse than having no tool.
 */
let parsed;
try {
  parsed = new URL(raw, "postgres://base");
} catch {
  /*
   * Only three characters in a password actually cause this, established by running
   * pg-connection-string against each candidate rather than reasoning from the URL spec:
   * / ? and #. Everything else — @ : [ ] % + = & \ | ^ and a space — parses and yields
   * the correct host.
   */
  const offenders = [
    ["/", "%2F", "slash"],
    ["?", "%3F", "question mark"],
    ["#", "%23", "hash"],
  ].filter(([ch]) => raw.includes(ch));

  fatal(
    "The connection string is not a parseable URL, so no connection can be opened.",
    (offenders.length
      ? "The password almost certainly contains one of these, unencoded:\n" +
        offenders.map(([c, e, n]) => `  ${c}  (${n})  →  ${e}`).join("\n")
      : "Characters that need percent-encoding in the password:\n" +
        "  /  (slash)          →  %2F\n" +
        "  ?  (question mark)  →  %3F\n" +
        "  #  (hash)           →  %23") +
      "\n\nAWS generates RDS passwords from an alphabet that includes \"/\", so this is\n" +
      "the usual cause after moving to RDS. Encode ONLY the password:\n\n" +
      "  node -e 'console.log(encodeURIComponent(process.argv[1]))' 'YOUR_PASSWORD'\n\n" +
      "then rebuild the URL as\n" +
      "  postgres://USER:ENCODED_PASSWORD@HOST:5432/DBNAME",
  );
  process.exit(1);
}

const host = parsed.hostname;
const port = Number(parsed.port || 5432);
const database = parsed.pathname.replace(/^\//, "") || "(none)";
const user = decodeURIComponent(parsed.username || "") || "(none)";
const sslmode = parsed.searchParams.get("sslmode");

line(OK, `Config read from ${source}`);
line(OK, `Target ${host}:${port}/${database} as user "${user}"`);

if (primary && fallback && primary !== fallback) {
  line(
    WARN,
    "PRIMARY_DATABASE_URL and DATABASE_URL point at DIFFERENT databases.",
    "The app uses PRIMARY_DATABASE_URL, but drizzle-kit reads DATABASE_URL directly — " +
      "so a migration can be applied to the wrong database. Delete the stale one.",
  );
}
if (sslmode === "disable") {
  line(
    WARN,
    "sslmode=disable is in the URL.",
    "The app ignores it in production and connects over TLS anyway, but remove it.",
  );
}

// ── Stage 2: DNS ─────────────────────────────────────────────────────────────
let addresses = [];
try {
  addresses = await dns.lookup(host, { all: true });
  line(OK, `DNS resolves to ${addresses.map((a) => a.address).join(", ")}`);
} catch (err) {
  fatal(
    `DNS cannot resolve "${host}" (${err.code ?? err.message}).`,
    "Check the hostname for typos.\n" +
      "If it is an RDS endpoint, confirm the instance still exists and copy the\n" +
      "endpoint from the RDS console rather than retyping it.",
  );
  process.exit(1);
}

// ── Stage 3: TCP ─────────────────────────────────────────────────────────────
// Separated from the pg connection on purpose: a TCP timeout means a firewall, while a
// pg error after a successful TCP connect means the database is reachable and the
// problem is credentials or schema. Conflating them is what makes this hard to diagnose.
const tcp = await new Promise((resolve) => {
  const socket = new net.Socket();
  const done = (result) => {
    socket.destroy();
    resolve(result);
  };
  socket.setTimeout(8000);
  socket.once("connect", () => done({ ok: true }));
  socket.once("timeout", () => done({ ok: false, why: "timeout" }));
  socket.once("error", (e) => done({ ok: false, why: e.code || e.message }));
  socket.connect(port, host);
});

if (!tcp.ok) {
  fatal(
    `Cannot open a TCP connection to ${host}:${port} (${tcp.why}).`,
    tcp.why === "timeout"
      ? "A timeout with working DNS is almost always a firewall, not the database.\n" +
        "For AWS RDS, check in this order:\n" +
        "  1. Security group: does its INBOUND rule allow TCP 5432 from wherever this\n" +
        "     is running? A Railway/Fly container has no fixed IP on most plans, so a\n" +
        "     rule scoped to one address will not match it.\n" +
        "  2. Public accessibility: an instance in a private subnet with\n" +
        "     'Publicly accessible = No' is unreachable from outside the VPC, whatever\n" +
        "     the security group says.\n" +
        "  3. Route table / NACL, if the instance is in a custom VPC.\n" +
        "Run this same command INSIDE the deployment to test the path that matters."
      : "The host actively refused the connection.\n" +
        "Check the port (RDS defaults to 5432) and that the instance is 'Available'.",
  );
  process.exit(1);
}
line(OK, `TCP connect to ${host}:${port} succeeded`);

// ── Stage 4 + 5: TLS and authentication ──────────────────────────────────────
async function tryConnect(ssl, label) {
  const client = new Client({
    host,
    port,
    database,
    user,
    password: decodeURIComponent(parsed.password || ""),
    ssl,
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    const r = await client.query(
      "select current_database() db, current_user usr, version() v, " +
        "(select ssl from pg_stat_ssl where pid = pg_backend_pid()) ssl",
    );
    await client.end();
    return { ok: true, row: r.rows[0], label };
  } catch (err) {
    await client.end().catch(() => {});
    return { ok: false, err, label };
  }
}

/*
 * Resolve the trust anchor exactly as src/dbConfig.ts does: an explicitly supplied
 * certificate if it contains one, otherwise the authorities bundled with the server.
 */
const supplied = process.env.DATABASE_CA_CERT?.trim();
const isRds = /\.rds\.amazonaws\.com$/i.test(host);
const bundled = isRds ? bundledRdsCa() : null;

let ca = null;
let caSource = null;
if (supplied) {
  ca = normaliseCaPem(supplied);
  if (ca) {
    /*
     * For an RDS host the bundled authorities are trusted IN ADDITION, exactly as the
     * server does it — otherwise a supplied certificate that is valid but wrong for this
     * server would fail here while the application succeeds.
     */
    if (bundled) {
      ca = `${ca}\n${bundled}`;
      caSource = "DATABASE_CA_CERT + bundled";
    } else {
      caSource = "DATABASE_CA_CERT";
    }
  } else {
    /*
     * The failure that caused the outage this tool was written for. A value whose newlines
     * arrived as the two characters \n yields no trust anchors, and OpenSSL reports it as
     * "self-signed certificate in certificate chain" — indistinguishable from a genuinely
     * untrusted certificate, which is why it went unrecognised for two rounds of guessing.
     */
    line(
      WARN,
      "DATABASE_CA_CERT is set but contains no usable certificate — IGNORING it.",
      "It must be the PEM text with real line breaks. The server ignores it too and uses\n" +
        "its bundled Amazon authorities, so the simplest fix is to unset the variable.",
    );
  }
}
if (!ca && bundled) {
  ca = bundled;
  caSource = "bundled with the server";
}

let conn = ca
  ? await tryConnect(
      { ca, rejectUnauthorized: true },
      `TLS, certificate verified (CA: ${caSource})`,
    )
  : null;

if (conn?.ok) {
  line(OK, conn.label);
} else {
  if (conn) {
    line(
      WARN,
      "TLS with certificate verification FAILED, retrying unverified.",
      caSource === "bundled with the server"
        ? `${conn.err.message} — the vendored RDS authorities did not verify this server. ` +
          "If AWS has rotated them, refresh with\n" +
          "  node scripts/update-rds-ca-bundle.mjs"
        : `${conn.err.message} — is DATABASE_CA_CERT the certificate authority for this ` +
          "server? For RDS you can unset it and use the bundled authorities.",
    );
  }
  conn = await tryConnect({ rejectUnauthorized: false }, "TLS, certificate NOT verified");
  if (conn.ok) {
    line(conn.row.ssl ? WARN : BAD, conn.label);
    if (!ca && !isRds) {
      line(
        WARN,
        "This host is not an RDS endpoint and no DATABASE_CA_CERT is set.",
        "Encrypted against passive capture, not against interception. Set " +
          "DATABASE_CA_CERT\nto this server's certificate authority to verify it.",
      );
    }
  }
}

if (!conn.ok) {
  const code = conn.err.code;
  const remedies = {
    "28P01":
      "The password is wrong.\n" +
      "If it contains @ : / ? or #, percent-encode it in the URL.",
    "28000":
      "The user is not allowed to connect.\n" +
      "Check pg_hba / the RDS master username, and that the user exists.",
    "3D000":
      `The database "${database}" does not exist on this server.\n` +
      "Create it, or correct the path at the end of the URL. After a restore the\n" +
      "database name is often not the one you expect.",
  };
  fatal(
    `Connected to the server but could not open a session (${code ?? conn.err.message}).`,
    remedies[code] ??
      `The server said: ${conn.err.message}\n` +
        "TCP works, so this is authentication or configuration, not networking.",
  );
  process.exit(1);
}

line(OK, `Authenticated — ${conn.row.v.split(",")[0]}`);
line(
  conn.row.ssl ? OK : BAD,
  conn.row.ssl ? "Connection is encrypted" : "Connection is NOT encrypted",
);

// ── Stage 6: schema ──────────────────────────────────────────────────────────
// The startup migrations are the reason a deployment fails. Some use
// CREATE TABLE IF NOT EXISTS and tolerate an empty database; others ALTER an existing
// table to add columns, and those throw if the table is not there. So "can I connect" is
// not enough — an empty but reachable database fails to boot just as hard.
const client = new Client({
  host,
  port,
  database,
  user,
  password: decodeURIComponent(parsed.password || ""),
  ssl: ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false },
});
await client.connect();

const REQUIRED = ["users", "wallets", "transactions", "sessions", "virtual_cards"];
const present = (
  await client.query(
    "select table_name from information_schema.tables where table_schema='public'",
  )
).rows.map((r) => r.table_name);

const missing = REQUIRED.filter((t) => !present.includes(t));

if (present.length === 0) {
  fatal(
    "The database is EMPTY — no tables in the public schema.",
    "This is why the deployment fails: startup migrations ALTER tables such as\n" +
      '"users" to add columns, and those statements throw when the table is absent.\n' +
      "Load the schema before deploying again:\n" +
      "  pnpm --filter @workspace/db exec drizzle-kit push\n" +
      "or restore your dump:\n" +
      "  pg_restore --no-owner --no-privileges -d \"$DATABASE_URL\" dump.pgdump",
  );
} else if (missing.length) {
  fatal(
    `${present.length} tables present, but these are missing: ${missing.join(", ")}.`,
    "A partial restore. Startup migrations that ALTER a missing table will throw.\n" +
      "Re-run the restore, or apply the schema with:\n" +
      "  pnpm --filter @workspace/db exec drizzle-kit push",
  );
} else {
  line(OK, `Schema present (${present.length} tables, all expected ones found)`);

  // Sequences are the classic partial-restore casualty: data lands, sequences do not,
  // and the failure surfaces much later as a duplicate-key error on the next insert
  // rather than at migration time.
  const seq = await client.query(`
    select c.relname as seq, s.last_value
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_sequences s on s.sequencename = c.relname
    where c.relkind = 'S' and n.nspname = 'public'
  `);
  const suspicious = seq.rows.filter((r) => r.last_value === null || Number(r.last_value) <= 1);
  if (seq.rows.length && suspicious.length) {
    line(
      WARN,
      `${suspicious.length} of ${seq.rows.length} sequences are still at their start value.`,
      "Harmless in a fresh database. In a RESTORED one it means sequences were not\n" +
        "      carried over, and the next insert will collide with existing rows.\n" +
        "      Fix with setval() per sequence, or re-restore including sequences.",
    );
  } else if (seq.rows.length) {
    line(OK, `${seq.rows.length} sequences look advanced`);
  }
}

// ── Stage 7: capacity ────────────────────────────────────────────────────────
// Neon's pooler absorbed excess connections; RDS enforces a hard ceiling shared by every
// client, and exceeding it fails new connections outright as "too many clients already",
// which presents as the entire API failing at once.
const caps = await client.query(
  "select current_setting('max_connections')::int mx, " +
    "(select count(*) from pg_stat_activity) used",
);
const { mx, used } = caps.rows[0];
const poolMax = Number(process.env.DATABASE_POOL_MAX ?? 10);
line(OK, `max_connections=${mx}, currently in use ${used}`);
if (poolMax * 2 + 5 > mx) {
  line(
    WARN,
    `Pool of ${poolMax} per replica may be too large for max_connections=${mx}.`,
    `Budget: ${poolMax} × replicas + headroom for migrations and psql must stay under ` +
      `${mx}.\n      Lower DATABASE_POOL_MAX or use a larger instance class.`,
  );
}

await client.end();

console.log(
  failed
    ? "\n  Verdict: NOT ready — fix the item above and run this again.\n"
    : "\n  Verdict: the database is reachable, authenticated and has its schema.\n" +
        "  If deployments still fail, the next place to look is the deploy log for the\n" +
        "  first line beginning [BOOT] or [DB].\n",
);
process.exit(failed ? 1 : 0);
