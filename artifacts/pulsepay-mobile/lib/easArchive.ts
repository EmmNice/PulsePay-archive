/**
 * Which files EAS uploads, modelled well enough to test.
 *
 * ## Why this exists
 *
 * `.easignore` was written to keep 203 MB of marketing assets out of the build archive, and
 * it did nothing at all. The EAS CLI archives a git project **with git**, which honours
 * `.gitignore` only — so every rule in `.easignore` was inert and the archive stayed at
 * 199 MB. `EAS_NO_VCS=1` switches the CLI to its file-copy archiver, which does read
 * `.easignore`. Measured: **199 MB → 3.4 MB.**
 *
 * That flip makes `.easignore` load-bearing in a way it was not before. Under git-based
 * archiving, `.env`, `uploads/` and `*.pem` were excluded because they are untracked —
 * `.gitignore` was quietly doing the protecting. In no-VCS mode nothing is untracked: the
 * archiver walks the working directory, and `.easignore` is the *only* thing standing
 * between a customer's KYC documents or a live `KYC_ENCRYPTION_KEY` and Expo's build
 * servers.
 *
 * So the rules are matched here, in code, and asserted in `easignore.test.ts`. A textual
 * check that the file "contains `uploads/`" cannot tell whether the pattern actually
 * matches `uploads/passport.jpg`, and that difference is the whole point.
 *
 * Deliberately not the `ignore` npm package: it is not a dependency of this app and adding
 * one to a mobile bundle to support a build-time test is the wrong trade. This implements
 * the gitignore subset `.easignore` actually uses, and `UNSUPPORTED_SYNTAX` fails the test
 * suite if a rule is ever added that this cannot faithfully model — so the model can never
 * silently drift from the file it claims to describe.
 */

/** A single parsed rule. */
interface Rule {
  /** Original line, for diagnostics. */
  raw: string;
  /** Regex matched against the POSIX-style path, relative to the archive root. */
  re: RegExp;
  /** `!` rules re-include. */
  negated: boolean;
  /** `foo/` only matches directories and their contents. */
  dirOnly: boolean;
}

/**
 * Syntax this model does NOT implement.
 *
 * Present so an unmodellable rule is a loud test failure rather than a silent gap: a
 * `[a-z]` character class or a `**` in the middle of a pattern would be matched by EAS and
 * ignored here, and the test would then be asserting something untrue about the archive.
 */
export const UNSUPPORTED_SYNTAX = /[[\]{}?]|\*\*[^/]/;

/** Parse a `.easignore` / `.gitignore` body into rules, in order. */
export function parseIgnore(body: string): { rules: Rule[]; unsupported: string[] } {
  const rules: Rule[] = [];
  const unsupported: string[] = [];

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (UNSUPPORTED_SYNTAX.test(trimmed)) {
      unsupported.push(trimmed);
      continue;
    }

    const negated = trimmed.startsWith('!');
    let pattern = negated ? trimmed.slice(1) : trimmed;

    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.slice(0, -1);

    /*
     * A pattern with no slash matches at ANY depth — `node_modules` catches
     * `artifacts/pulsepay-mobile/node_modules`. One containing a slash is anchored to the
     * archive root. This is the rule people most often get wrong when hand-reading an
     * ignore file, and it is why `uploads/` protects the directory wherever it appears.
     */
    const anchored = pattern.includes('/');
    const cleaned = pattern.replace(/^\//, '');

    const body_ = cleaned
      .split('/')
      .map((seg) =>
        seg
          .split('*')
          .map((part) => part.replace(/[.+^${}()|\\]/g, '\\$&'))
          .join('[^/]*'),
      )
      .join('/');

    // Match the entry itself, and anything beneath it.
    const prefix = anchored ? '^' : '^(?:.*/)?';
    rules.push({
      raw: trimmed,
      re: new RegExp(`${prefix}${body_}(?:/.*)?$`),
      negated,
      dirOnly,
    });
  }

  return { rules, unsupported };
}

/**
 * Would this path be uploaded?
 *
 * Later rules win, matching gitignore semantics, so a `!` re-inclusion after an exclusion
 * takes effect. `path` is POSIX-style and relative to the archive root (the repo root).
 */
export function isIgnored(path: string, rules: Rule[]): { ignored: boolean; by?: string } {
  let ignored = false;
  let by: string | undefined;
  for (const rule of rules) {
    if (!rule.re.test(path)) continue;
    ignored = !rule.negated;
    by = rule.raw;
  }
  return { ignored, by };
}

/** Convenience: parse and test in one call. */
export function ignoredBy(body: string, path: string): { ignored: boolean; by?: string } {
  return isIgnored(path, parseIgnore(body).rules);
}
