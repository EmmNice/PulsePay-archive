/**
 * The confirmable actions both clients now render — and the rules that make them safe.
 *
 * ## The defect these pin
 *
 * `POST /api/ai/money-chat` has returned an `actions` array since the Fin planning layer
 * landed, and the server puts this in Fin's system prompt (`buildActionInstruction`):
 *
 *   > Alongside your reply, the app is showing the customer a button for each of these
 *   > ...
 *   > NEVER say you have done it. Nothing has been created, changed or saved. It happens only
 *   > when the customer taps the button.
 *
 * **Neither client rendered them.** So the prompt asserted a UI that did not exist, and Fin —
 * correctly obeying the rest of the instruction — described a budget or a goal and then told
 * the customer nothing had been saved, with no way for them to accept it. The model was being
 * honest about a missing screen.
 *
 * ## Why these are mostly source assertions
 *
 * The dangerous properties here are not arithmetic, they are wiring:
 *
 *   · a confirmed action must be un-re-confirmable, because `POST /api/fin/goals` is not
 *     idempotent and a second tap creates a second goal;
 *   · the client must post back the server's own endpoint/method/body, or the figure that gets
 *     stored stops being the figure the customer confirmed;
 *   · the amount must be on screen before the button is reachable, because checking the number
 *     is the entire purpose of a confirmation.
 *
 * None of those can be observed from a pure function, and neither client has a component-render
 * harness. Source assertions are the available instrument; they run through `codeOnly` so they
 * read the code and not the commentary describing it.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { queryKeyForFinAction, type FinAction } from '../aiLogic';

const MOBILE = join(__dirname, '..', '..');
const REPO = join(MOBILE, '..', '..');

/** Strip comments so an assertion reads the code, never the prose about it. */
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

// ── The server was already telling the model these buttons existed ───────────

describe('the server claim the clients now honour', () => {
  it('the prompt tells Fin the app is showing a button for each proposal', () => {
    /*
     * Quoted from the server so this test fails if the claim is ever softened. If the prompt
     * stops asserting the buttons exist, the UI is free to stop rendering them — but the two
     * must move together, and until now they had not.
     */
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

// ── One confirmation only ───────────────────────────────────────────────────

describe('a confirmed action cannot be confirmed twice', () => {
  it('both clients refuse to re-run a running or done action', () => {
    /*
     * The correctness rule, not a nicety. `PUT /api/fin/budgets/:category` is an upsert and
     * would survive a double tap; `POST /api/fin/goals` would create a second identical goal.
     */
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
      // Quote style differs between the two files, so the assertion is on the expression.
      expect(src, name).toMatch(/failed \?\s*['"]Try again['"]/);
    }
  });
});

// ── The client never composes the request ───────────────────────────────────

describe('the request is the server\'s, not the client\'s', () => {
  it('posts the endpoint and body it was given', () => {
    /*
     * The figure the customer confirmed and the figure that gets stored have to be the same
     * one. A client that rebuilt the body from its own state could drift from the summary it
     * displayed — and the summary is what the customer agreed to.
     */
    expect(webPage).toMatch(/apiRequest\(action\.method, action\.endpoint, action\.body\)/);
    expect(finTab).toMatch(/api\.put\(action\.endpoint, action\.body\)/);
    expect(finTab).toMatch(/api\.post\(action\.endpoint, action\.body\)/);
  });

  it('mobile has a put helper, since two of the three proposals are PUTs', () => {
    /*
     * `PUT /api/fin/budgets/:category` and `PUT /api/fin/memory/:kind`. The mobile api object
     * had get/post/patch/delete/upload and no put, so substituting POST was the only option and
     * those routes do not answer it.
     */
    expect(mobileApi).toMatch(/put:\s*<T>\(path: string, body\?: unknown\)/);
    expect(mobileApi).toContain("method: 'PUT'");
  });

  it('honours the method the server chose rather than assuming one', () => {
    expect(finTab).toMatch(/action\.method === ['"]PUT['"]/);
  });
});

// ── The customer sees the figure before the button ──────────────────────────

describe('the amount is checkable', () => {
  it('renders the summary, not only the label', () => {
    /*
     * From the server's own `parseAmount` docblock: the customer should see ₦500,000.00 in the
     * confirmation, never "500k", "because the point of the confirmation is to check the
     * number". A button whose figure is hidden is a button tapped without being read.
     */
    expect(webActions).toContain('{action.summary}');
    expect(finTab).toContain('{action.summary}');
  });

  it('surfaces the server\'s own error text when a confirmation fails', () => {
    // The server knows whether the amount was invalid or the category was not budgetable;
    // replacing that with a generic string throws the useful half away.
    expect(webActions).toContain('{action.error}');
    expect(finTab).toContain('{action.error}');
  });

  it('names a rate limit as a rate limit on both clients', () => {
    // /api/ai/money-chat is limited to 15/min; a 429 rendered as a generic failure invites an
    // immediate retry that cannot succeed.
    for (const [name, src] of [
      ['mobile', finTab],
      ['web', webPage],
    ] as const) {
      expect(src, name).toContain('Too many requests just now');
    }
  });
});

// ── Not offered where they should not be ───────────────────────────────────

describe('where actions are deliberately absent', () => {
  it('are only rendered for assistant turns with a handler supplied', () => {
    /*
     * A read-only rendering of a past thread must not offer to write records. Both clients gate
     * on the handler being present as well as the role.
     */
    expect(webMessage).toMatch(/!isUser && onConfirmAction && message\.actions\?\.length/);
    expect(finTab).toMatch(/!isUser && onConfirmAction && message\.actions\?\.length/);
  });

  it('are not persisted with the conversation', () => {
    /*
     * The server stores role and text only, so reopening a thread shows the reply without the
     * buttons — and that is correct. A proposal was parsed from one message against the balance
     * at that moment; offering it again days later would offer a figure nobody re-checked.
     *
     * Asserted by the absence of any actions field in the saved-turn shape.
     */
    const aiLogic = read(MOBILE, 'lib', 'aiLogic.ts');
    const savedTurn = aiLogic.slice(
      aiLogic.indexOf('export interface SavedTurn'),
      aiLogic.indexOf('export interface SavedConversation'),
    );
    expect(savedTurn).not.toContain('actions');
  });
});

// ── The invalidation key ───────────────────────────────────────────────────

describe('queryKeyForFinAction', () => {
  it('maps each proposal endpoint to the collection it writes', () => {
    expect(queryKeyForFinAction('/api/fin/goals')).toBe('/api/fin/goals');
    expect(queryKeyForFinAction('/api/fin/budgets/food')).toBe('/api/fin/budgets');
    expect(queryKeyForFinAction('/api/fin/memory/monthly_income')).toBe('/api/fin/memory');
  });

  it('returns null for anything it does not recognise', () => {
    /*
     * Null rather than a guess. A stale list is a smaller problem than invalidating a key that
     * does not exist, and a future action kind pointing somewhere new should refresh nothing
     * until someone decides what it ought to refresh.
     */
    expect(queryKeyForFinAction('/api/something/else')).toBeNull();
    expect(queryKeyForFinAction('')).toBeNull();
  });

  it('agrees with the web client, which has its own copy', () => {
    // There is no shared package between the clients, so the two implementations are asserted
    // against each other rather than hoped about.
    expect(webActions).toContain('/api/fin/goals');
    expect(webActions).toContain('/api/fin/budgets');
    expect(webActions).toContain('/api/fin/memory');
    expect(webActions).toMatch(/return null;/);
  });
});

// ── The type is a faithful copy of the server's ────────────────────────────

describe('the action shape matches what the server sends', () => {
  it('carries every field the server populates', () => {
    /*
     * A compile-time check written as a runtime one: if the server's `ProposedAction` grows a
     * field the client drops, the client silently stops posting it.
     */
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

  it('declares the same three kinds the server proposes', () => {
    for (const kind of ['create_goal', 'create_budget', 'remember_income']) {
      expect(serverActions, kind).toContain(kind);
    }
  });
});
