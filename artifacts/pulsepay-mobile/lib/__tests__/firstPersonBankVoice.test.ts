/**
 * PulsePay speaks as the bank, not as a middleman with suppliers.
 *
 * ## The report
 *
 * > "don't make us look like third party I don't like those wording use a tier one bank working"
 *
 * Filed against two screens in particular:
 *
 *   • the withdrawal confirmation — *"We've asked your card issuer to release $1.00. ₦1,379.00 will
 *     land in your wallet once they confirm"*;
 *   • the withdrawal form — *"Your card provider won't move less than $1.00 off a card."*
 *
 * Both are accurate and both are the wrong voice. A tier-one bank does not tell a customer which
 * of its suppliers it is waiting on, and it does not attribute its own product limits to a third
 * party. GTBank does not say "our card provider won't allow this" — it says "the minimum is $1.00".
 * The customer is not buying a relationship with the issuer; they are banking with PulsePay.
 *
 * The rule is narrower than "never mention an issuer", which is why this test looks for PHRASES
 * rather than the words:
 *
 *   • **Attribution of a limit or a refusal to a supplier** — "your card provider won't", "the
 *     issuer requires", "our card provider needs". The limit is PulsePay's to state.
 *   • **Deferring an action to a supplier** — "we've asked your card issuer to", "waiting on your
 *     card issuer". PulsePay performed the action; the plumbing is not the customer's business.
 *   • **Making the customer wait on a third party's decision** — "once they confirm". Say when it
 *     will arrive, not whose permission is outstanding.
 *
 * ## What is deliberately still allowed
 *
 * Code COMMENTS may say "issuer" as much as they like — the mechanics are real and engineers need
 * the vocabulary. So this reads code with comments stripped, in the same way and for the same reason
 * as `pinPromptsAreIdentical.test.ts`: a rule that cannot be documented without breaking itself is a
 * rule somebody deletes.
 *
 * Some customer-facing uses are also legitimate and are NOT banned. "Contact your card issuer" would
 * be right if a customer genuinely had to; a dispute-rights disclosure naming the issuing bank is a
 * regulatory requirement, not marketing. The banned list is the evasive constructions, not the noun.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');

/**
 * The WEB customer app, which this test did not read.
 *
 * That omission is not cosmetic — it is why the report came back. `VirtualCards.tsx` carried
 * *"₦1,379.00 will land in your wallet once your card issuer confirms"* and *"We are still
 * confirming this funding with your card issuer"* for as long as this file has existed: the same
 * sentences, in the same voice, on the same flows, on the platform nobody was checking. Every
 * rule below already banned them. A rule enforced on one of two customer-facing apps is a rule
 * that guarantees the two apps disagree.
 *
 * Only the CUSTOMER surface is walked. The admin console is deliberately excluded, and the
 * exclusion is the OPPOSITE requirement rather than an exemption: an operator reconciling a card
 * funding must be told which rail it is on — "the issuer (Swerv)" on `pages/Admin.tsx` is there
 * precisely so nobody refunds a Swerv reference against 9PSB's ledger. The customer must never see
 * a supplier's name; the operator must always see it.
 *
 * Matched on the PATH rather than on a directory name, because the admin console is not confined
 * to a directory — `pages/Admin.tsx`, `pages/AdminLogin.tsx` and `pages/AcceptAdminInvite.tsx` all
 * sit among the customer pages. A `components/admin`-only exclusion missed all three.
 */
const WEB_ROOT = join(ROOT, '..', 'pulsepay-web', 'src');
const WEB_CUSTOMER_DIRS = ['pages', 'components', 'features'];
const isAdminSurface = (path: string): boolean => /(^|[/\\])admin|Admin[A-Za-z]*\.tsx?$/i.test(path);

/** Every screen and component that can put words in front of a customer, on BOTH apps. */
function uiFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === '__tests__' || entry === 'node_modules' || entry.startsWith('.')) continue;
      const full = join(dir, entry);
      if (isAdminSurface(full)) continue;
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (/\.tsx?$/.test(entry)) {
        out.push(full);
      }
    }
  };
  for (const dir of ['app', 'components']) walk(join(ROOT, dir));
  for (const dir of WEB_CUSTOMER_DIRS) {
    const full = join(WEB_ROOT, dir);
    try {
      if (statSync(full).isDirectory()) walk(full);
    } catch {
      /*
       * The web app not being on disk must fail loudly, not silently halve the scan — that is
       * exactly how this test came to cover one app. The `finds the UI files` assertion below
       * checks for a known web file by name, so a missing tree is caught there rather than
       * shrugged off here.
       */
    }
  }
  return out;
}

/**
 * Source with comments removed.
 *
 * Both block and line comments, plus the leading `*` continuation lines of a JSDoc — a docblock
 * explaining why "we've asked your card issuer" was wrong must not itself register as the phrase.
 */
const codeOnly = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/^\s*\*.*$/gm, ' ');

/**
 * The constructions that give the game away, as regexes over customer copy.
 *
 * Each is a SHAPE rather than a word: "issuer" alone is fine, "we've asked your issuer" is not.
 */
const BANNED: { pattern: RegExp; why: string }[] = [
  {
    pattern: /(we|we'?ve|we have)\s+(asked|requested)\s+(your|our|the)\s+(card\s+)?(issuer|provider)/i,
    why: 'defers PulsePay\u2019s own action to a supplier — state what PulsePay did',
  },
  {
    pattern: /(your|our|the)\s+(card\s+)?(issuer|provider)\s+(won'?t|will not|does ?n'?t|requires?|needs?|refuses?)/i,
    why: 'attributes a PulsePay limit to a supplier — state the limit as ours',
  },
  {
    pattern: /waiting on (your|our|the)\s+(card\s+)?(issuer|provider)/i,
    why: 'names whose permission is outstanding — say what is happening instead',
  },
  {
    pattern: /once they confirm/i,
    why: 'makes the customer wait on a third party\u2019s decision — say when the money arrives',
  },
  {
    /*
     * `your` added to the alternation, and it is the whole reason two screens slipped through.
     * The rule read `(our|the)`, so "with the card issuer" was banned while "with **your** card
     * issuer" — the more evasive of the two, because it tells the customer they have a
     * relationship with a company they have never heard of — was allowed. Both the mobile
     * funding dialog and the web funding toast used exactly that form.
     */
    pattern: /(with|at|by) (our|the|your) (card )?(issuer|provider)\b/i,
    why: 'stages a PulsePay action at a supplier — the plumbing is not the customer\u2019s business',
  },
  {
    /*
     * The companion to `once they confirm`, which only caught the pronoun. Naming the supplier
     * outright — "once your card issuer confirms" — is the same sentence and worse.
     */
    pattern: /once (our|the|your) (card )?(issuer|provider) (confirms?|approves?|responds?)/i,
    why: 'makes the customer wait on a named third party — say when the money arrives',
  },
  {
    /*
     * "Your card issuer doesn't hold a PIN for this card type" was accurate and read as PulsePay
     * disclaiming responsibility for its own product's behaviour. A bank states what its card
     * does; it does not explain which supplier decided.
     */
    pattern: /(our|the|your) (card )?(issuer|provider) (does ?n'?t|do ?n'?t|holds? no|has no)/i,
    why: 'explains a PulsePay product limitation as a supplier\u2019s decision — state what the card does',
  },
];

describe('customer copy speaks in the first person, as the bank', () => {
  const files = uiFiles();

  it('finds the UI files to scan at all', () => {
    // A walker that silently matched nothing would make every assertion below vacuous.
    expect(files.length).toBeGreaterThan(40);
    expect(files.some((f) => f.endsWith('card-detail.tsx'))).toBe(true);
    /*
     * BOTH apps, by name. The scan silently covering only mobile is not a hypothetical failure
     * mode — it is the one that actually happened, and a count threshold would not have caught it
     * because mobile alone clears 40 files comfortably.
     */
    expect(
      files.some((f) => f.includes('pulsepay-web') && f.endsWith('VirtualCards.tsx')),
      'the web customer app must be scanned too — the copy that prompted this report lived there',
    ).toBe(true);
    /*
     * And the admin console must NOT be — including `pages/Admin.tsx`, which is where the first
     * attempt at this exclusion leaked. Naming the rail is required for an operator.
     */
    expect(files.some((f) => f.includes(join('components', 'admin')))).toBe(false);
    expect(
      files.some((f) => f.endsWith('Admin.tsx')),
      'the admin console must be exempt — an operator has to be told which rail a reference is on',
    ).toBe(false);
  });

  for (const { pattern, why } of BANNED) {
    it(`never says ${String(pattern)} — ${why}`, () => {
      const offenders: string[] = [];
      for (const file of files) {
        const code = codeOnly(readFileSync(file, 'utf8'));
        code.split('\n').forEach((line, i) => {
          if (pattern.test(line)) {
            offenders.push(`${file.slice(ROOT.length + 1)}:${i + 1}  ${line.trim().slice(0, 110)}`);
          }
        });
      }
      expect(offenders, `${why}\n\n${offenders.join('\n')}`).toEqual([]);
    });
  }

  it('the two screens from the report say it in PulsePay\u2019s own voice', () => {
    /*
     * Positive assertions, because banning a phrase does not guarantee the replacement is any good —
     * "your wallet will be credited" with no timescale would pass every rule above and tell the
     * customer nothing.
     */
    const cardDetail = readFileSync(join(ROOT, 'app', 'card-detail.tsx'), 'utf8');
    /*
     * Revised to a supplied copy spec. The previous wording — "We're moving $1.00 off your card" —
     * fixed the third-party problem and introduced a smaller one: it narrates PulsePay's own
     * activity. An institution states the STATUS of an instruction rather than describing itself
     * doing things, so this is passive and settled: "is being processed", "will be credited".
     *
     * The rules in this file are unaffected either way; both versions pass them. These assertions pin
     * the agreed wording so it is not drifted back by a later tidy-up.
     */
    expect(cardDetail, 'the withdrawal confirmation states the status of the instruction').toContain(
      'withdrawal is being processed.',
    );
    expect(cardDetail, 'and credits the customer\u2019s own wallet, in their words').toMatch(
      /will be credited to your main wallet shortly/,
    );
    expect(cardDetail, 'and still commits to telling them, which is the one promise we keep').toMatch(
      /receive a notification once the transfer completes/,
    );
    expect(cardDetail, 'the confirm button is Done, not OK').toMatch(/label: 'Done'/);
    expect(cardDetail, 'the minimum is stated as ours, not a supplier\u2019s rule').toMatch(
      /The smallest amount you can move off a card is \$/,
    );
  });
});
