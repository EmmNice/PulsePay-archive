/**
 * Verify that the production bundle actually boots.
 *
 * tsc and vitest work on unbundled source, so a bundling failure such as an unresolved
 * pdfkit dependency only shows up when dist/index.mjs runs. This starts the bundle with
 * an unreachable DATABASE_URL and waits for "Server listening", which proves every module
 * imported and the HTTP server bound. The later connection failures are expected.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "dist", "index.mjs");
const fundingIdentityCli = path.join(here, "dist", "migrate_card_transaction_identity.mjs");
const PREPARE_DDL = "ALTER TABLE card_transactions ADD COLUMN IF NOT EXISTS provider_name text";

if (!existsSync(fundingIdentityCli)) {
  console.error("✖ funding-identity prepare CLI is missing from the production build");
  process.exit(1);
}

const serverBundle = readFileSync(entry, "utf8");
const migrationBundle = readFileSync(fundingIdentityCli, "utf8");
if (serverBundle.includes(PREPARE_DDL)) {
  console.error("✖ normal API bundle contains funding-identity prepare DDL");
  process.exit(1);
}
if (!migrationBundle.includes(PREPARE_DDL)) {
  console.error("✖ standalone funding-identity CLI does not contain the prepare phase");
  process.exit(1);
}
console.log("  normal API bundle excludes funding-identity prepare DDL ✓");

/*
 * The deploy waits for the prepare CLI to exit before starting the new image. The shared
 * pool in db.ts (min: 2, keepAlive) keeps the event loop alive, so the CLI must close the
 * pool and have an unref'd exit watchdog. Checked statically because a behavioural check
 * would need a live database.
 */
if (!migrationBundle.includes("pool.end") && !/\.end\(\)/.test(migrationBundle)) {
  console.error("✖ funding-identity CLI never closes the database pool — the deploy gate will hang");
  process.exit(1);
}
if (!migrationBundle.includes("so the deploy gate is not blocked")) {
  console.error("✖ funding-identity CLI is missing the forced-exit watchdog");
  process.exit(1);
}
console.log("  funding-identity CLI closes its pool and cannot hang the deploy gate ✓");

const TIMEOUT_MS = 45_000;
const SUCCESS = "Server listening";

/** Failures that mean the bundle is broken, as opposed to the database being absent. */
const FATAL_PATTERNS = [
  /MODULE_NOT_FOUND/,
  /Cannot find module/,
  /Cannot find package/,
  /ERR_MODULE_NOT_FOUND/,
  /is not a function/,
  /SyntaxError/,
  /ReferenceError/,
  /migrate_card_transaction_identity:prepare/,
  /prepare\/index phase complete/,
];

const PORT = 20000 + (process.pid % 20000);

const child = spawn(process.execPath, [entry], {
  cwd: here,
  env: {
    ...process.env,
    NODE_ENV: "production",
    /*
     * 192.0.2.1 is TEST-NET-1 (RFC 5737) and unroutable, so the connect hangs instead of
     * being refused. That keeps the process listening and mid-boot for the /api/health
     * probe; with a closed port it exits before the probe can connect.
     */
    DATABASE_URL: "postgres://verify:verify@192.0.2.1:5432/verify",
    // index.ts rejects PORT=0, so pick a concrete high port.
    PORT: String(PORT),
    // Keep the check quiet and side-effect free.
    RESEND_API_KEY: "",
    TERMII_API_KEY: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
let settled = false;

function finish(code, message) {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  child.kill("SIGKILL");
  if (code === 0) {
    console.log(`✔ bundle boots — reached "${SUCCESS}"`);
  } else {
    console.error(`✖ bundle failed to boot: ${message}\n`);
    console.error("─── captured output ───");
    console.error(output.slice(0, 8000));
  }
  process.exit(code);
}

/**
 * Check that `/api/health` is registered while the app is still booting.
 *
 * The server listens before migrations run, so a health route registered at the end of
 * boot returns 404 and the platform fails the deploy. Only 404 fails; 503 and 200 are
 * both correct. Anything stricter would be flaky against a process with no database.
 */
async function probeHealth() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 404) {
      const body = await res.text().catch(() => "");
      finish(
        1,
        `/api/health answered 404 while booting — the healthcheck route is not registered ` +
          `until after the migrations, so the platform will fail the deploy. Register it ` +
          `above the boot IIFE in app.ts. Body: ${body.slice(0, 200)}`,
      );
      return;
    }
    console.log(`  /api/health answered ${res.status} during boot (not 404) ✓`);
  } catch (err) {
    /*
     * Refused, reset or timed out. Logged but not fatal. A timeout means nothing answered
     * on an open socket, for example a health route behind the Postgres-backed rate limiter.
     */
    console.log(`  /api/health probe did not complete (${err?.name ?? "error"}) — not asserted`);
  }
  finish(0);
}

function inspect(chunk) {
  output += chunk;
  if (output.includes(SUCCESS) && !settled) {
    // Listening, so the socket is accepting. Probe before declaring success.
    void probeHealth();
    return;
  }
  for (const p of FATAL_PATTERNS) {
    if (p.test(output)) {
      finish(1, `matched ${p} before the server started listening`);
      return;
    }
  }
}

child.stdout.on("data", (d) => inspect(String(d)));
child.stderr.on("data", (d) => inspect(String(d)));

child.on("exit", (code) => {
  // Exiting before "Server listening" is a boot failure, whatever the code.
  if (!settled) finish(1, `process exited (code ${code}) before listening`);
});

const timer = setTimeout(() => {
  finish(1, `timed out after ${TIMEOUT_MS}ms without reaching "${SUCCESS}"`);
}, TIMEOUT_MS);
