import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { queryKeyForFinAction, type FinAction } from '../aiLogic';

const MOBILE = join(__dirname, '..', '..');
const REPO = join(MOBILE, '..', '..');

function codeOnly(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          out += source[i];
          i++;
        }
        out += source[i];
        i++;
      }
      out += source[i] ?? '';
      i++;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const read = (...p: string[]) => codeOnly(readFileSync(join(...p), 'utf8'));

const finTab = read(MOBILE, 'app', '(tabs)', 'fin.tsx');
const mobileApi = read(MOBILE, 'lib', 'api.ts');
const webPage = read(REPO, 'artifacts', 'pulsepay-web', 'src', 'pages', 'MoneyAI.tsx');
const webActions = read(
  REPO, 'artifacts', 'pulsepay-web', 'src', 'features', 'fin', 'FinActions.tsx',
);
const webMessage = read(
  REPO, 'artifacts', 'pulsepay-web', 'src', 'features', 'fin', 'FinMessage.tsx',
);
const serverActions = read(
  REPO, 'artifacts', 'api-server', 'src', 'fin', 'actions.ts',
);

describe('the server claim the clients now honour', () => {
  it('the prompt tells Fin the app is showing a button for each proposal', () => {
    expect(serverActions).toContain('the app is showing the customer a button for each of these');
  });

  it('the prompt forbids Fin from claiming anything was saved', () => {
    expect(serverActions).toContain('NEVER say you have done it');
  });

  it('both clients read the actions off the chat response', () => {
    for (const [name, src] of [
      ['mobile', finTab],
      ['web', webPage],
    ] as const) {
      expect(src, name).toMatch(/actions:\s*Array\.isArray\(data\.actions\)/);
    }
  });
});

describe('a confirmed action cannot be confirmed twice', () => {
  it('both clients refuse to re-run a running or done action', () => {
    for (const [name, src] of [
      ['mobile', finTab],
      ['web', webPage],
    ] as const) {
      expect(src, name).toMatch(
        /action\.status === ['"]running['"] \|\| action\.status === ['"]done['"]\) return;/,
      );
    }
  });

  it('both clients disable the control once done', () => {
    expect(finTab).toMatch(/disabled=\{done \|\| running\}/);
    expect(webActions).toMatch(/disabled=\{done \|\| running\}/);
  });

  it('offers Try again only after a failure, because a failure wrote nothing', () => {
    for (const [name, src] of [
      ['mobile', finTab],
      ['web', webActions],
    ] as const) {
      expect(src, name).toMatch(/failed \?\s*['"]Try again['"]/);
    }
  });
});

describe('the request is the server\'s, not the client\'s', () => {
  it('posts the endpoint it was given, and adds nothing but the PIN', () => {
    expect(webPage).toMatch(/apiRequest\(action\.method, action\.endpoint, action\.body\)/);
    // Mobile sends `body`, which is the server's `action.body` plus the transaction PIN when the
    // action needs one. The PIN is the single thing the client contributes, because it is typed by
    // the customer and must never travel from the server or be stored with the action.
    expect(finTab).toMatch(/api\.put\(action\.endpoint, body\)/);
    expect(finTab).toMatch(/api\.post\(action\.endpoint, body\)/);
    expect(finTab).toMatch(/const body = pin \? \{ \.\.\.action\.body, pin \} : action\.body/);
  });

  it('never invents an endpoint of its own', () => {
    // The endpoint is always the one the server issued. A client-chosen path would be a request to
    // proxy an arbitrary call through Fin's confirmation UI.
    for (const source of [webPage, finTab]) {
      expect(source).not.toMatch(/api\.(post|put)\(['"]\/api\/fin\/(budgets|goals|memory)/);
      expect(source).not.toMatch(/api\.(post|put)\(['"]\/api\/vault/);
    }
  });

  it('mobile has a put helper, since two of the three proposals are PUTs', () => {
    expect(mobileApi).toMatch(/put:\s*<T>\(path: string, body\?: unknown\)/);
    expect(mobileApi).toContain("method: 'PUT'");
  });

  it('honours the method the server chose rather than assuming one', () => {
    expect(finTab).toMatch(/action\.method === ['"]PUT['"]/);
  });
});

describe('the amount is checkable', () => {
  it('renders the summary, not only the label', () => {
    expect(webActions).toContain('{action.summary}');
    expect(finTab).toContain('{action.summary}');
  });

  it('surfaces the server\'s own error text when a confirmation fails', () => {
    expect(webActions).toContain('{action.error}');
    expect(finTab).toContain('{action.error}');
  });

  it('names a rate limit as a rate limit on both clients', () => {
    for (const [name, src] of [
      ['mobile', finTab],
      ['web', webPage],
    ] as const) {
      expect(src, name).toContain('Too many requests just now');
    }
  });
});

describe('where actions are deliberately absent', () => {
  it('are only rendered for assistant turns with a handler supplied', () => {
    expect(webMessage).toMatch(/!isUser && onConfirmAction && message\.actions\?\.length/);
    expect(finTab).toMatch(/!isUser && onConfirmAction && message\.actions\?\.length/);
  });

  it('are not persisted with the conversation', () => {
    const aiLogic = read(MOBILE, 'lib', 'aiLogic.ts');
    const savedTurn = aiLogic.slice(
      aiLogic.indexOf('export interface SavedTurn'),
      aiLogic.indexOf('export interface SavedConversation'),
    );
    expect(savedTurn).not.toContain('actions');
  });
});

describe('queryKeyForFinAction', () => {
  it('maps each proposal endpoint to the collection it writes', () => {
    expect(queryKeyForFinAction('/api/fin/goals')).toBe('/api/fin/goals');
    expect(queryKeyForFinAction('/api/fin/budgets/food')).toBe('/api/fin/budgets');
    expect(queryKeyForFinAction('/api/fin/memory/monthly_income')).toBe('/api/fin/memory');
  });

  it('returns null for anything it does not recognise', () => {
    expect(queryKeyForFinAction('/api/something/else')).toBeNull();
    expect(queryKeyForFinAction('')).toBeNull();
  });

  it('agrees with the web client, which has its own copy', () => {
    expect(webActions).toContain('/api/fin/goals');
    expect(webActions).toContain('/api/fin/budgets');
    expect(webActions).toContain('/api/fin/memory');
    expect(webActions).toMatch(/return null;/);
  });
});

describe('the action shape matches what the server sends', () => {
  it('carries every field the server populates', () => {
    const action: FinAction = {
      kind: 'create_budget',
      label: 'Set this budget',
      summary: 'Set the Food budget to ₦80,000.00 a month.',
      endpoint: '/api/fin/budgets/food',
      method: 'PUT',
      body: { limit: 80_000 },
    };
    expect(Object.keys(action).sort()).toEqual(
      ['body', 'endpoint', 'kind', 'label', 'method', 'summary'].sort(),
    );
  });

  /*
   * Every kind on the server's allowlist is actually proposed by the proposer.
   *
   * This used to name three kinds literally, one of which — `create_goal` — had been removed from the
   * product months earlier and survived only as a word inside a comment. The test passed while
   * asserting something untrue, which is worse than no test.
   *
   * Reading the allowlist instead means the assertion follows the code: add a kind and this test asks
   * where it is proposed, remove one and it stops asking.
   */
  it('proposes every kind the server allows', () => {
    const allowlist = read(
      REPO, 'artifacts', 'api-server', 'src', 'fin', 'actionSafety.ts',
    );
    const block = allowlist.slice(
      allowlist.indexOf('export const SAFE_FIN_ACTIONS'),
      allowlist.indexOf('] as const);'),
    );
    const kinds = [...block.matchAll(/^\s*"([a-z_]+)",$/gm)].map((m) => m[1]!);

    expect(kinds.length, 'no kinds parsed from SAFE_FIN_ACTIONS').toBeGreaterThan(2);
    for (const kind of kinds) {
      expect(serverActions, `${kind} is allowed but never proposed`).toContain(`"${kind}"`);
    }
  });

  it('no longer proposes anything that needs a PIN', () => {
    // Setting up automatic saving was the only PIN-gated action, and it moved to the Vault screen.
    // The clients keep their PIN sheet for proposals recorded before that change.
    expect(serverActions).not.toContain('"create_auto_fund"');
    expect(serverActions).not.toContain('"update_auto_fund"');
  });
});
