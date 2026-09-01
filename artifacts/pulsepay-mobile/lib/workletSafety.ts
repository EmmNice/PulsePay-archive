/**
 * lib/workletSafety.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Find imported functions being called from inside a Reanimated worklet.
 *
 * ## The crash this exists because of
 *
 * `components/LaunchReveal.tsx` contained:
 *
 *     const lockupStyle = useAnimatedStyle(() => ({
 *       transform: [{ scale: interpolate(exit.value, [0, 1], [1, handoffScale()]) }],
 *     }));
 *
 * `handoffScale` is an ordinary function exported by `@workspace/launch-sequence`. That
 * one call killed the app on launch on every Android release build.
 *
 * `react-native-worklets/plugin` workletizes the inline arrow handed to
 * `useAnimatedStyle`, but it cannot workletize a function imported from another module,
 * and a plain function cannot be cloned into the UI runtime — it arrives as a
 * non-callable stub. Calling it aborts the UI thread.
 *
 * ## Why a source check, and why this is worth a whole module
 *
 * Nothing else in the toolchain catches it:
 *
 *   - **TypeScript is happy.** `handoffScale(): number` returning a number into a number
 *     position is correct in every way the type system can express. The violation is
 *     about which JS *runtime* the call happens on, which types do not model.
 *   - **The bundler is happy.** `expo export` produced a valid Hermes bundle.
 *   - **Development is happy.** In `__DEV__` Reanimated raises a readable
 *     `ReanimatedError`. In release that check is compiled out, so the same code that
 *     merely warns on a dev client silently aborts the process in the build you ship.
 *   - **No test could see it.** This project has no component tests — React Native's
 *     Flow-typed source defeats the Vitest transform — so nothing ever rendered the
 *     component, and a crash on the UI thread is not observable from JS anyway.
 *
 * That combination is the argument for a source check: the failure is invisible to every
 * other gate, and its consequence is the whole app failing to open.
 *
 * ## What it deliberately does NOT do
 *
 * It is not a JS parser and does not try to be. It strips comments and string literals,
 * matches worklet bodies by brace balance, and reports BARE calls — `foo(...)` — to
 * identifiers the file imported. That covers the failure mode precisely.
 *
 * Method calls (`Dimensions.get()`, `obj.fn()`) are out of scope: they are far rarer in
 * worklets and including them would produce false positives on every `Math.min` and
 * `array.map`, which is how a check like this gets suppressed and then deleted.
 */

/** Modules whose exports are worklet-safe by design. */
const WORKLET_SAFE_MODULES = [
  /*
   * Everything Reanimated exports for use in a worklet is itself workletized —
   * `interpolate`, `clamp`, `withTiming`, `runOnJS`, `cancelAnimation` and the rest. This
   * is the module the safe calls come from, which is why the check is about the SOURCE of
   * an identifier rather than a list of names.
   */
  'react-native-reanimated',
  'react-native-worklets',
];

/**
 * Hook calls whose function argument the worklets plugin turns into a worklet.
 *
 * A function reaching the UI runtime any other way carries an explicit `'worklet'`
 * directive, which is handled separately below.
 */
const WORKLET_HOOKS = [
  'useAnimatedStyle',
  'useDerivedValue',
  'useAnimatedReaction',
  'useAnimatedScrollHandler',
  'useFrameCallback',
  'useAnimatedProps',
  'useAnimatedKeyboard',
];

/** JS keywords and control flow that the call regex would otherwise pick up. */
const NOT_CALLS = new Set([
  'if', 'for', 'while', 'switch', 'return', 'function', 'typeof', 'catch', 'do',
  'else', 'new', 'delete', 'void', 'await', 'yield', 'in', 'of', 'instanceof',
  'require', 'import', 'super', 'this',
]);

export interface WorkletViolation {
  /** The imported identifier that is called inside a worklet. */
  callee: string;
  /** The module it was imported from. */
  from: string;
  /** Which worklet it appears in — a hook name, or "'worklet' function". */
  context: string;
  /** 1-based line number of the offending call. */
  line: number;
}

/**
 * Remove comments, KEEPING string contents intact.
 *
 * Needed separately from `neutralise` because import specifiers are strings: blanking
 * every string turns `from 'react-native-reanimated'` into `from '                     '`,
 * and then no import can be attributed to a module — which made the first version of this
 * check report `interpolate` (the one call that is always safe) as a violation.
 */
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

/** Remove comments and neutralise string/template contents, preserving offsets. */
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

/** Map every imported identifier in a file to the module it came from. */
export function collectImports(source: string): Map<string, string> {
  const imports = new Map<string, string>();
  const re = /import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const clause = m[1];
    const from = m[2];
    /*
     * `import type { … } from …` binds nothing at runtime, so nothing in it can be called
     * and none of it should be attributed to a module. Skipped as a whole statement —
     * checking each specifier individually misses this form, because the `type` keyword is
     * on the clause, not on the names inside the braces.
     */
    if (/^type\s/.test(clause.trim())) continue;
    // Named: { a, b as c }
    const named = clause.match(/\{([\s\S]*?)\}/);
    if (named) {
      for (const part of named[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        // `import { type Foo }` and `import type { … }` bind nothing at runtime.
        if (name && !/^type\b/.test(part.trim())) imports.set(name, from);
      }
    }
    // Default and namespace, with the named block removed so it is not re-scanned.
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

/** Extract the balanced `{...}` or `(...)` body starting at `open`. */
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

/**
 * Regions that execute as worklets, with a label for each.
 *
 * Takes BOTH views of the source, and the split matters:
 *
 *   - `scanned` (string contents blanked) is what bodies are sliced from and balanced on.
 *     A `{` or `}` inside a string literal would otherwise throw the brace matching off.
 *   - `stripped` (strings intact) is where the `'worklet'` DIRECTIVE is found, because the
 *     directive IS a string — in `scanned` it has been blanked to `'       '` and cannot
 *     be matched at all. Missing this is why the first version of this check silently
 *     ignored every explicitly-marked worklet.
 *
 * Both transformations preserve length, so an offset means the same thing in each.
 */
function workletRegions(
  stripped: string,
  scanned: string,
): { body: string; start: number; context: string }[] {
  const regions: { body: string; start: number; context: string }[] = [];

  // Hook names are code, identical in both views.
  for (const hook of WORKLET_HOOKS) {
    const re = new RegExp(`\\b${hook}\\s*\\(`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(scanned))) {
      const paren = m.index + m[0].length - 1;
      const arg = balanced(scanned, paren);
      if (arg) regions.push({ body: arg.body, start: paren, context: `${hook}()` });
    }
  }

  /*
   * Explicit `'worklet'` directives. The body is the enclosing braces, found by scanning
   * backwards to the nearest `{` — crude, but a directive is always the first statement of
   * its function, so the nearest preceding brace is that function's.
   */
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

/** Names of functions declared in this file that are themselves worklets. */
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

/**
 * Imported functions called from inside a worklet in `source`.
 *
 * Returns an empty array for a clean file. `filePath` is only used for reporting.
 */
export function findWorkletViolations(source: string): WorkletViolation[] {
  /*
   * Two different views of the same source, deliberately:
   *
   *   - imports are read from a COMMENT-STRIPPED copy, because the module specifier is a
   *     string and must survive;
   *   - worklet bodies and calls are scanned in a copy with string CONTENTS blanked too,
   *     so `const label = 'handoffScale()'` is not mistaken for a call.
   *
   * Both transformations preserve length and newlines, so offsets and line numbers agree
   * between them.
   */
  const scanned = neutralise(source);
  const stripped = stripComments(source);
  const imports = collectImports(stripped);
  if (imports.size === 0) return [];

  // `stripped`, because a local worklet is recognised by its `'worklet'` string directive.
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
      if (!from) continue; // local, a parameter, or a global — out of scope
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

/** A human-readable explanation for one violation, for the test's failure message. */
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
