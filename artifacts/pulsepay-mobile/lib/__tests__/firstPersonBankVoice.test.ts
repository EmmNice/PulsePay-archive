import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');

const WEB_ROOT = join(ROOT, '..', 'pulsepay-web', 'src');
const WEB_CUSTOMER_DIRS = ['pages', 'components', 'features'];
const isAdminSurface = (path: string): boolean => /(^|[/\\])admin|Admin[A-Za-z]*\.tsx?$/i.test(path);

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
    }
  }
  return out;
}

const codeOnly = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/^\s*\*.*$/gm, ' ');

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
    pattern: /(with|at|by) (our|the|your) (card )?(issuer|provider)\b/i,
    why: 'stages a PulsePay action at a supplier — the plumbing is not the customer\u2019s business',
  },
  {
    pattern: /once (our|the|your) (card )?(issuer|provider) (confirms?|approves?|responds?)/i,
    why: 'makes the customer wait on a named third party — say when the money arrives',
  },
  {
    pattern: /(our|the|your) (card )?(issuer|provider) (does ?n'?t|do ?n'?t|holds? no|has no)/i,
    why: 'explains a PulsePay product limitation as a supplier\u2019s decision — state what the card does',
  },
];

describe('customer copy speaks in the first person, as the bank', () => {
  const files = uiFiles();

  it('finds the UI files to scan at all', () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files.some((f) => f.endsWith('card-detail.tsx'))).toBe(true);
    expect(
      files.some((f) => f.includes('pulsepay-web') && f.endsWith('VirtualCards.tsx')),
      'the web customer app must be scanned too — the copy that prompted this report lived there',
    ).toBe(true);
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
    const cardDetail = readFileSync(join(ROOT, 'app', 'card-detail.tsx'), 'utf8');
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
