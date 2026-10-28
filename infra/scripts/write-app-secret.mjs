#!/usr/bin/env node
// Creates or updates `pulsepay/<env>/app` in Secrets Manager.
//
// Usage:
//   railway variables --service PulsePay --json \
//     | node infra/scripts/write-app-secret.mjs <dev|prod>
//
// Reads provider credentials from the JSON on stdin (Railway's variables today), then replaces
// everything that must be unique per environment: the database URL, the session and PII keys,
// the 9PSB reference namespace and the staff bootstrap password. Nothing is printed except key
// names, so the output is safe to keep in a terminal log.

import { randomBytes, randomInt } from "node:crypto";
import { execFileSync } from "node:child_process";

const envName = process.argv[2];
if (envName !== "dev" && envName !== "prod") {
  console.error("usage: write-app-secret.mjs <dev|prod> < variables.json");
  process.exit(2);
}

const KEYS = [
  "PSB_BASE_URL", "PSB_WAAS_CLIENT_ID", "PSB_WAAS_CLIENT_SECRET", "PSB_WAAS_USERNAME",
  "PSB_WAAS_PASSWORD", "PSB_WEBHOOK_USERNAME", "PSB_WEBHOOK_PASSWORD", "PSB_VAS_API_KEY",
  "PSB_VAS_SECRET_KEY", "PSB_VAS_DEBIT_ACCOUNT", "SWERV_BUSINESS_ID", "SWERV_PUBLIC_KEY",
  "SWERV_SECRET_KEY", "SWERV_WEBHOOK_SECRET",
  "FLW_SECRET_KEY", "FLW_SECRET_HASH", "RESEND_API_KEY",
  "RESEND_WEBHOOK_SECRET", "GEMINI_API_KEY", "BRANDFETCH_API_KEY", "BRANDFETCH_CLIENT_ID",
  "EXPO_ACCESS_TOKEN", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "STAFF_BOOTSTRAP_EMAIL",
  "STAFF_BOOTSTRAP_NAME", "ADMIN_USER_ID", "SUPPORT_EMAIL", "SANDBOX_PHONE_OTP",
];

const aws = (...args) =>
  execFileSync("aws", [...args, "--region", process.env.AWS_REGION ?? "us-east-1", "--output", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const stdin = await new Promise((resolve) => {
  let data = "";
  process.stdin.on("data", (c) => (data += c)).on("end", () => resolve(data));
});
const source = JSON.parse(stdin || "{}");

const secretName = `pulsepay/${envName}/app`;
let existing = {};
try {
  existing = JSON.parse(JSON.parse(aws("secretsmanager", "get-secret-value", "--secret-id", secretName)).SecretString);
} catch {
  // first write
}

const master = JSON.parse(
  JSON.parse(aws("secretsmanager", "get-secret-value", "--secret-id", `pulsepay/${envName}/db-master`)).SecretString,
);

const namespace = () => {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const alnum = `${letters}23456789`;
  let s = letters[randomInt(letters.length)];
  for (let i = 0; i < 7; i++) s += alnum[randomInt(alnum.length)];
  return s;
};

// VTpass is retired (bills fall back to Flutterwave only), so its keys are never copied.
const value = {};
for (const key of KEYS) if (source[key] !== undefined) value[key] = String(source[key]);

// Values that identify an environment's data. Prod is a MOVE of the existing deployment, so it
// takes them from the source: a new KYC key could not decrypt existing PII, a new session key
// would sign everyone out, and a new 9PSB namespace is a new provider identity. Dev generates
// its own. Either way an existing value in Secrets Manager wins, so a re-run never rotates one.
const IDENTITY_KEYS = ["SESSION_SECRET", "KYC_ENCRYPTION_KEY", "PSB_VAS_REFERENCE_ERA", "STAFF_BOOTSTRAP_PASSWORD"];
if (envName === "prod") {
  for (const key of IDENTITY_KEYS) {
    if (!existing[key] && source[key] === undefined) {
      console.error(`prod needs ${key} from the source deployment; refusing to generate one`);
      process.exit(1);
    }
  }
}
const fromSource = (key) => (envName === "prod" && source[key] !== undefined ? String(source[key]) : undefined);

// No sslmode in the URL: the API's dbConfig verifies TLS against the bundled RDS CA, and a URL
// sslmode would make pg build its own TLS options and drop that CA.
value.DATABASE_URL =
  `postgresql://${encodeURIComponent(master.username)}:${encodeURIComponent(master.password)}` +
  `@${master.host}:${master.port}/${master.dbname ?? "pulsepay"}`;
value.SESSION_SECRET = existing.SESSION_SECRET ?? fromSource("SESSION_SECRET") ?? randomBytes(48).toString("base64url");
value.KYC_ENCRYPTION_KEY = existing.KYC_ENCRYPTION_KEY ?? fromSource("KYC_ENCRYPTION_KEY") ?? randomBytes(32).toString("hex");
value.PSB_VAS_REFERENCE_ERA = existing.PSB_VAS_REFERENCE_ERA ?? fromSource("PSB_VAS_REFERENCE_ERA") ?? namespace();
value.STAFF_BOOTSTRAP_PASSWORD = existing.STAFF_BOOTSTRAP_PASSWORD ?? fromSource("STAFF_BOOTSTRAP_PASSWORD") ?? randomBytes(18).toString("base64url");

const body = JSON.stringify(value);
try {
  aws("secretsmanager", "put-secret-value", "--secret-id", secretName, "--secret-string", body);
  console.log(`updated ${secretName}`);
} catch {
  aws("secretsmanager", "create-secret", "--name", secretName, "--secret-string", body,
    "--tags", "Key=project,Value=pulsepay", `Key=environment,Value=${envName}`);
  console.log(`created ${secretName}`);
}
console.log(`keys: ${Object.keys(value).sort().join(", ")}`);
const missing = KEYS.filter((k) => !(k in value));
if (missing.length) console.log(`not in source (left unset): ${missing.join(", ")}`);
