import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..", "..", "..", "..");

function trackedFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  return out.toString("utf8").split("\0").filter(Boolean);
}

const PATTERNS: Array<{ name: string; re: RegExp }> = [
  {
    name: "JWT / bearer token",
    re: /eyJ[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]{20,}){1,2}/,
  },
  {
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

const SKIP_EXTENSIONS = /\.(png|jpg|jpeg|gif|webp|ico|ttf|otf|woff2?|apk|aab|keystore|jks|pdf|zip)$/i;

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
      continue;
    }
    if (text.length > 4 * 1024 * 1024) continue;

    for (const { name, re } of PATTERNS) {
      if (isExempt(file, name)) continue;
      const hit = re.exec(text);
      if (hit) {
        const line = text.slice(0, hit.index).split("\n").length;
        findings.push(`${file}:${line} — ${name}`);
      }
    }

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
