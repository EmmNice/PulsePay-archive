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
  /*
   * A UUID in a credential position.
   *
   * Several platforms issue API keys that are bare UUIDs, which have no prefix to match on. UUIDs in
   * general are not banned, because most here are legitimate identifiers (the Expo `projectId`, vendor
   * Postman request ids). What marks a secret is the name it is assigned to.
   */
  {
    name: "UUID in a credential position",
    re: /(?:token|secret|password|passwd|credential|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key)["'\s]*[:=]\s*["'`]?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/i,
  },
  {
    name: "bearer UUID",
    re: /Bearer\s+[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/,
  },
  /*
   * Flutterwave live secret key. The trailing length requirement is needed because `flutterwave.ts`
   * and `PaymentConfig.ts` compare against the bare literal `"FLWSECK-"`, which the prefix alone would
   * match. `FLWSECK_TEST-` uses an underscore and is not matched.
   */
  {
    name: "Flutterwave live secret key",
    re: /\bFLWSECK-[0-9a-fA-F]{24,}/,
  },
  {
    name: "GitHub token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b/,
  },
  {
    name: "Slack token",
    re: /\bxox[baprs]-[A-Za-z0-9-]{20,}/,
  },
  {
    name: "session cookie token",
    re: /\b(?:JSESSIONID|PHPSESSID|connect\.sid|pulse_user_session|pulse_admin_session|pulse_staff_session)\s*=\s*[A-Za-z0-9%._=-]{8,}/i,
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

  /*
   * A scanner that matches nothing passes whether the tree is clean or the pattern is broken, so each
   * pattern is checked against a synthetic secret. Fixtures are assembled at runtime from fragments,
   * so this file never holds a credential-shaped literal and needs no exemption from the scan.
   */
  describe("each pattern actually detects what it claims", () => {
    const uuid = [
      "aaaaaaaa",
      "bbbb",
      "cccc",
      "dddd",
      "eeeeeeeeeeee",
    ].join("-");

    const cases: Array<[string, string]> = [
      ["UUID in a credential position", `DEPLOY_${"TOKEN"}=${uuid}`],
      ["UUID in a credential position", `{ "api${"Key"}": "${uuid}" }`],
      ["bearer UUID", `Authorization: ${"Bearer"} ${uuid}`],
      ["Flutterwave live secret key", `FLWSECK${"-"}${"0123456789abcdef".repeat(2)}`],
      ["GitHub token", `gh${"p"}_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`],
      ["Slack token", `xo${"xb"}-${"1234567890"}-${"0987654321"}-${"abcdefghijABCDEF"}`],
      ["AWS access key id", `AK${"IA"}${"ABCDEFGHIJKLMNOP"}`],
      ["session cookie token", `JSESSION${"ID"}=${"a".repeat(32)}`],
      ["session cookie token", `pulse_user_${"session"}=s%3A${"a".repeat(24)}.${"b".repeat(24)}`],
      ["session cookie token", `connect${".sid"}=s%3A${"a".repeat(24)}.${"b".repeat(24)}`],
      ["session cookie token", `pulse_staff_${"session"}=s%3A${"a".repeat(24)}.${"b".repeat(24)}`],
      ["JWT / bearer token", ["ey" + "J0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9", "a".repeat(24), "b".repeat(24)].join(".")],
    ];

    for (const [patternName, fixture] of cases) {
      it(`catches a ${patternName}`, () => {
        const pattern = PATTERNS.find((p) => p.name === patternName);
        expect(pattern, `no pattern named ${patternName}`).toBeDefined();
        expect(pattern!.re.test(fixture), `${patternName} did not match its own fixture`).toBe(true);
      });
    }

    it("does not flag the public Expo projectId or a plain identifier UUID", () => {
      // These must stay legal, which is why the UUID rule is scoped to credential names.
      const legitimate = [`"projectId": "${uuid}"`, `https://u.expo.dev/${uuid}`, `reference ${uuid}`];
      const uuidRules = PATTERNS.filter((p) => p.name === "UUID in a credential position" || p.name === "bearer UUID");
      for (const text of legitimate) {
        for (const rule of uuidRules) {
          expect(rule.re.test(text), `${rule.name} wrongly flagged: ${text}`).toBe(false);
        }
      }
    });
  });
});
