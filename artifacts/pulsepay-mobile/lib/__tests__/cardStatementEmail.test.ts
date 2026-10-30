import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8');

describe('card statement', () => {
  const card = read('app', 'card-detail.tsx');

  it('is emailed like the account statement, not downloaded', () => {
    expect(card).toContain('`/api/cards/${encodeURIComponent(String(cardId))}/statement`');
    expect(card).not.toContain('/statement.pdf');
    expect(card).not.toContain('downloadAndShare');
  });

  it('confirms it was sent, and to which address', () => {
    expect(card).toContain("title: 'Statement sent'");
    expect(card).toContain("sent?.sentTo ?? 'your email'");
    expect(card).toContain("title: 'Statement not sent'");
  });
});

describe('card movement icons', () => {
  const icon = read('components', 'CardOperationIcon.tsx');

  it('uses solid card glyphs that exist in the icon font', () => {
    const table = icon.slice(icon.indexOf('CARD_OPERATION_GLYPH'), icon.indexOf('};'));
    const glyphs = [...table.matchAll(/: '([a-z-]+)',/g)].map((m) => m[1]!);
    expect(glyphs).toEqual(['credit-card-plus', 'credit-card-minus', 'credit-card', 'percent-circle', 'credit-card-refund']);
    const mapPath = [
      join(ROOT, 'node_modules', '@expo', 'vector-icons', 'build', 'vendor', 'react-native-vector-icons', 'glyphmaps', 'MaterialCommunityIcons.json'),
    ].find(existsSync);
    if (mapPath) {
      const map = JSON.parse(readFileSync(mapPath, 'utf8'));
      for (const g of glyphs) expect(map[g], g).toBeDefined();
    }
  });

  it('replaces the thin outline arrows on the card transaction list and detail', () => {
    const card = read('app', 'card-detail.tsx');
    expect(card).toContain('<CardOperationIcon icon={ownOp.icon} size={40} />');
    expect(card).toContain('<CardOperationIcon icon={ownOp.icon} size={52} />');
    expect(card).not.toContain('<Feather name={ownOp.icon}');
    const activity = read('components', 'CardActivity.tsx');
    expect(activity).not.toContain('<Feather name={own.icon}');
    // The card screen's recent list and the full list use the same icon for the same row.
    expect(activity).toContain('<CardOperationIcon icon={own.icon} size={40} />');
    expect(activity).not.toContain("kind: 'card', network");
  });
});
