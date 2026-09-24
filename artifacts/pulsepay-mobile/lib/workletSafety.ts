const WORKLET_SAFE_MODULES = [
  'react-native-reanimated',
  'react-native-worklets',
];

const WORKLET_HOOKS = [
  'useAnimatedStyle',
  'useDerivedValue',
  'useAnimatedReaction',
  'useAnimatedScrollHandler',
  'useFrameCallback',
  'useAnimatedProps',
  'useAnimatedKeyboard',
];

const NOT_CALLS = new Set([
  'if', 'for', 'while', 'switch', 'return', 'function', 'typeof', 'catch', 'do',
  'else', 'new', 'delete', 'void', 'await', 'yield', 'in', 'of', 'instanceof',
  'require', 'import', 'super', 'this',
]);

export interface WorkletViolation {
  callee: string;
  from: string;
  context: string;
  line: number;
}

function stripComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const two = source.slice(i, i + 2);
    if (two === '//') {
      while (i < n && source[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (two === '/*') {
      while (i < n && source.slice(i, i + 2) !== '*/') { out += source[i] === '\n' ? '\n' : ' '; i++; }
      out += '  '; i += 2;
      continue;
    }
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += quote; i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') { out += source.slice(i, i + 2); i += 2; continue; }
        out += source[i]; i++;
      }
      if (i < n) { out += quote; i++; }
      continue;
    }
    out += ch; i++;
  }
  return out;
}

function neutralise(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const two = source.slice(i, i + 2);
    if (two === '//') {
      while (i < n && source[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (two === '/*') {
      while (i < n && source.slice(i, i + 2) !== '*/') { out += source[i] === '\n' ? '\n' : ' '; i++; }
      out += '  '; i += 2;
      continue;
    }
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += quote; i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') { out += '  '; i += 2; continue; }
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) { out += quote; i++; }
      continue;
    }
    out += ch; i++;
  }
  return out;
}

export function collectImports(source: string): Map<string, string> {
  const imports = new Map<string, string>();
  const re = /import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const clause = m[1];
    const from = m[2];
    if (/^type\s/.test(clause.trim())) continue;
    const named = clause.match(/\{([\s\S]*?)\}/);
    if (named) {
      for (const part of named[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name && !/^type\b/.test(part.trim())) imports.set(name, from);
      }
    }
    const rest = clause.replace(/\{[\s\S]*?\}/, '').replace(/^type\s+/, '');
    for (const part of rest.split(',')) {
      const t = part.trim();
      if (!t) continue;
      const ns = t.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (ns) { imports.set(ns[1], from); continue; }
      if (/^[A-Za-z_$][\w$]*$/.test(t)) imports.set(t, from);
    }
  }
  return imports;
}

function balanced(text: string, open: number): { body: string; end: number } | null {
  const closers: Record<string, string> = { '{': '}', '(': ')' };
  const openCh = text[open];
  const closeCh = closers[openCh];
  if (!closeCh) return null;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === openCh) depth++;
    else if (text[i] === closeCh) {
      depth--;
      if (depth === 0) return { body: text.slice(open, i + 1), end: i };
    }
  }
  return null;
}

function workletRegions(
  stripped: string,
  scanned: string,
): { body: string; start: number; context: string }[] {
  const regions: { body: string; start: number; context: string }[] = [];

  for (const hook of WORKLET_HOOKS) {
    const re = new RegExp(`\\b${hook}\\s*\\(`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(scanned))) {
      const paren = m.index + m[0].length - 1;
      const arg = balanced(scanned, paren);
      if (arg) regions.push({ body: arg.body, start: paren, context: `${hook}()` });
    }
  }

  const directive = /['"]worklet['"]\s*;/g;
  let d: RegExpExecArray | null;
  while ((d = directive.exec(stripped))) {
    let i = d.index;
    while (i > 0 && scanned[i] !== '{') i--;
    if (scanned[i] === '{') {
      const b = balanced(scanned, i);
      if (b) regions.push({ body: b.body, start: i, context: "'worklet' function" });
    }
  }

  return regions;
}

function localWorkletNames(text: string): Set<string> {
  const names = new Set<string>();
  const re = /(?:function\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=)[^{;]*\{\s*['"]worklet['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = m[1] ?? m[2];
    if (name) names.add(name);
  }
  return names;
}

export function findWorkletViolations(source: string): WorkletViolation[] {
  const scanned = neutralise(source);
  const stripped = stripComments(source);
  const imports = collectImports(stripped);
  if (imports.size === 0) return [];

  const localWorklets = localWorkletNames(stripped);
  const lineOf = (index: number) => scanned.slice(0, index).split('\n').length;

  const violations: WorkletViolation[] = [];
  const seen = new Set<string>();

  for (const region of workletRegions(stripped, scanned)) {
    const callRe = /(\.?)\b([A-Za-z_$][\w$]*)\s*\(/g;
    let c: RegExpExecArray | null;
    while ((c = callRe.exec(region.body))) {
      const isMethod = c[1] === '.';
      const callee = c[2];
      if (isMethod || NOT_CALLS.has(callee)) continue;
      if (localWorklets.has(callee)) continue;

      const from = imports.get(callee);
      if (!from) continue;
      if (WORKLET_SAFE_MODULES.includes(from)) continue;

      const line = lineOf(region.start + c.index);
      const key = `${callee}:${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      violations.push({ callee, from, context: region.context, line });
    }
  }

  return violations.sort((a, b) => a.line - b.line);
}

export function explainViolation(v: WorkletViolation, file: string): string {
  return (
    `${file}:${v.line} calls ${v.callee}() — imported from "${v.from}" — inside ${v.context}. ` +
    `A function imported from another module is NOT workletized, cannot be cloned into ` +
    `the UI runtime, and aborts the process when the worklet runs in a release build. ` +
    `Development only warns, so this ships silently. Hoist the call out of the worklet ` +
    `and capture its RESULT (a number/string/plain object serialises fine), or give the ` +
    `function a 'worklet' directive if it is mobile-only.`
  );
}
