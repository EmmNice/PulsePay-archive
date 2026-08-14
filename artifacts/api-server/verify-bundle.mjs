/**
 * Verify that the production bundle actually boots.
 *
 * WHY THIS EXISTS
 *
 * typecheck, unit tests and the web build all passed while the api-server bundle
 * was completely unbootable. Adding pdfkit put `import PDFDocument from "pdfkit"`
 * at the top of statements.ts; esbuild bundled it, could not resolve
 * pdfkit -> fontkit -> @swc/helpers, and the process died with MODULE_NOT_FOUND at
 * module load — before it ever listened.
 *
 * Nothing caught it:
 *   • tsc type-checks source, not the bundle.
 *   • vitest imports the modules directly, unbundled, so pdfkit resolved fine.
 *   • the web build is a different package entirely.
 *   • Railway's health check DID catch it, and correctly kept the previous deploy
 *     serving — which meant production looked healthy while five merged PRs sat
 *     undeployed behind a build that could never start. A silent rollback is the
 *     worst kind of failure: nothing is down, so nothing alerts.
 *
 * The only honest check is to run the artefact that ships and confirm it reaches
 * the point of listening. A deliberately unreachable DATABASE_URL is used so the
 * test needs no database: boot order is migrations-then-listen, so "Server
 * listening" appearing at all proves every module imported and the HTTP server
 * bound. The subsequent connection failures are expected and ignored.
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, "dist", "index.mjs");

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
];

const child = spawn(process.execPath, [entry], {
  cwd: here,
  env: {
    ...process.env,
    NODE_ENV: "production",
    // Unreachable on purpose: proves boot without needing a database.
    DATABASE_URL: "postgres://verify:verify@127.0.0.1:1/verify",
    // A concrete high port: index.ts validates PORT and rejects 0, so "let the OS
    // choose" is not available here.
    PORT: String(20000 + (process.pid % 20000)),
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

function inspect(chunk) {
  output += chunk;
  if (output.includes(SUCCESS)) finish(0);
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
