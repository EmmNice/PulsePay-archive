interface Rule {
  raw: string;
  re: RegExp;
  negated: boolean;
  dirOnly: boolean;
}

export const UNSUPPORTED_SYNTAX = /[[\]{}?]|\*\*[^/]/;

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

export function ignoredBy(body: string, path: string): { ignored: boolean; by?: string } {
  return isIgnored(path, parseIgnore(body).rules);
}
