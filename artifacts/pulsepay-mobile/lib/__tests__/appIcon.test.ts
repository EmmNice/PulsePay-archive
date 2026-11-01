import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const mci = require('@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialCommunityIcons.json');

describe('filled menu icons', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'components', 'AppIcon.tsx'), 'utf8');
  const targets = [...src.matchAll(/:\s*'([a-z0-9-]+)',/g)].map((m) => m[1]);

  it('maps to glyphs that exist, so no icon renders as a blank box', () => {
    expect(targets.length).toBeGreaterThan(20);
    for (const name of targets) expect(mci[name], name).toBeDefined();
  });

  it('is what the menu rows and service tiles draw', () => {
    for (const f of ['components/MenuList.tsx', 'app/(tabs)/more.tsx', 'app/(tabs)/index.tsx', 'app/(tabs)/transfer.tsx']) {
      expect(readFileSync(join(__dirname, '..', '..', f), 'utf8'), f).toContain('<AppIcon');
    }
  });
});
