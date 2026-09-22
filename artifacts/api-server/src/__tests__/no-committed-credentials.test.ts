/**
 * No credential-shaped value may be committed to this repository.
 *
 * ## Why this exists
 *
 * Two separate leaks were found in this repo, and both had already been merged:
 *
 *   1. An **Expo access token**, written verbatim into a committed Markdown document — a
 *      credential that can publish arbitrary JavaScript over the air to every installed handset.
 *   2. **9PSB bearer JWTs**, in three committed Postman collections. Expired, so not
 *      exploitable, but they also disclosed the provider's internal issuer host
 *      (`http://10.185.223.23:8080/realms/9psb`) and an operator username.
 *
 * Both were removed from HEAD. Removal is **not a fix** — git history retains them, and
 * history is what an attacker clones — so the only real remedy is revocation. What this test
 * does is stop the *next* one arriving, which is the part that is actually preventable.
 *
 * It is a test rather than a pre-commit hook because hooks are skippable and are not run in
 * CI. `pnpm verify` is the gate this project actually relies on.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..", "..", "..", "..");

/** Every file git tracks. Untracked scratch files are not our problem. */
function trackedFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  return out.toString("utf8").split("\0").filter(Boolean);
}

/**
 * Patterns that indicate a real credential rather than a reference to one.
 *
 * Deliberately narrow. A scanner that flags `EXPO_TOKEN=…` in documentation, or a base64
 * integrity hash in a lockfile, gets muted within a week and then protects nothing — so each
 * pattern here requires the SHAPE of a secret, not a mention of one.
 */
const PATTERNS: Array<{ name: string; re: RegExp }> = [
  {
    // A JWT: base64url JSON object followed by one or two more base64url segments.
    name: "JWT / bearer token",
    re: /eyJ[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]{20,}){1,2}/,
  },
  {
    // The Expo personal-token shape: four alphanumerics, a dash, then 35 more.
    name: "Expo access token",
    re: /\b[A-Za-z0-9]{4}-[A-Za-z0-9]{35}\b/,
  },
  {
    name: "AWS access key id",
    re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  },
  {
    name: "private key block",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
];

/**
 * Files exempt from a specific pattern, each with a stated reason.
 *
 * An allowlist with reasons is maintainable; a blanket skip is how a scanner stops working.
 */
const EXEMPT: Array<{ file: RegExp; pattern: string; why: string }> = [
  {
    file: /pnpm-lock\.yaml$/,
    pattern: "Expo access token",
    why: "npm integrity hashes are base64 and coincidentally match the dash-separated shape.",
  },
  {
    file: /pnpm-lock\.yaml$/,
    pattern: "JWT / bearer token",
    why: "sha512 integrity values are base64 and can begin with eyJ by chance.",
  },
  {
    /*
     * Named individually rather than exempting every `*.test.ts`. A blanket exemption for
     * tests would be a hole big enough to hide a real secret in, and "it was in a test file"
     * is not a reason a leaked credential is safe.
     */
    file: /__tests__\/clientErrors\.test\.ts$/,
    pattern: "JWT / bearer token",
    why:
      "The canonical jwt.io example token (sub: 1234567890), used to assert that " +
      "scrubClientText redacts JWT-shaped strings. A test for redaction has to contain the " +
      "shape it redacts.",
  },
  {
    file: /__tests__\/no-committed-credentials\.test\.ts$/,
    pattern: "Expo access token",
    why: "This file quotes the shape in order to search for it.",
  },
];

function isExempt(file: string, pattern: string): boolean {
  return EXEMPT.some((e) => e.pattern === pattern && e.file.test(file));
}

/** Text files only — a binary asset that happens to contain the bytes is noise. */
const SKIP_EXTENSIONS = /\.(png|jpg|jpeg|gif|webp|ico|ttf|otf|woff2?|apk|aab|keystore|jks|pdf|zip)$/i;

/**
 * ONE pass over the tracked files, at module load.
 *
 * The first version ran two separate scans, each reading every tracked file — about 6.5
 * seconds, which passed in isolation and then TIMED OUT under the full parallel suite
 * against Vitest's 5s default. A guard that only works when run alone is not a guard, so the
 * work is done once and the assertions read the result.
 */
const scan = (() => {
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  const KNOWN_LEAKED_SHA256_PREFIX = "62d505bab460";
  const EXPO_SHAPE = /\b[A-Za-z0-9]{4}-[A-Za-z0-9]{35}\b/g;

  const files = trackedFiles();
  const findings: string[] = [];
  const leakedTokenIn: string[] = [];

  for (const file of files) {
    if (SKIP_EXTENSIONS.test(file)) continue;
    let text: string;
    try {
      text = readFileSync(join(REPO, file), "utf8");
    } catch {
      continue; // unreadable, or deleted-but-staged
    }
    if (text.length > 4 * 1024 * 1024) continue;

    for (const { name, re } of PATTERNS) {
      if (isExempt(file, name)) continue;
      const hit = re.exec(text);
      if (hit) {
        const line = text.slice(0, hit.index).split("\n").length;
        // Names the file and the KIND, never the value — a test log is itself somewhere a
        // secret should not be printed.
        findings.push(`${file}:${line} — ${name}`);
      }
    }

    /*
     * The known-leaked Expo token, matched by HASH so this file does not itself republish
     * the value it is checking for. Only asserts it is absent from the working tree — it
     * stays live in git history until it is revoked.
     */
    for (const candidate of text.match(EXPO_SHAPE) ?? []) {
      if (createHash("sha256").update(candidate).digest("hex").startsWith(KNOWN_LEAKED_SHA256_PREFIX)) {
        leakedTokenIn.push(file);
      }
    }
  }

  return { fileCount: files.length, findings, leakedTokenIn };
})();

describe("no committed credentials", () => {
  it("found the tracked files to scan", () => {
    // A scan that silently matches nothing reports success, which is worse than no scan.
    expect(scan.fileCount).toBeGreaterThan(100);
  });

  it("contains no credential-shaped value", () => {
    expect(
      scan.findings,
      "A credential-shaped value is committed. Redact it, then REVOKE it — redaction does " +
        "not help, because git history keeps the original and history is what gets cloned.",
    ).toEqual([]);
  });

  it("the leaked Expo token specifically is gone from HEAD", () => {
    expect(scan.leakedTokenIn, "files still containing the known-leaked Expo token").toEqual([]);
  });
});
