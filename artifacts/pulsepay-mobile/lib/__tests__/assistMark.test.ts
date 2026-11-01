import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MOBILE = path.join(import.meta.dirname, '..', '..', 'components', 'brand', 'AssistMark.tsx');
const WEB = path.join(
  import.meta.dirname, '..', '..', '..',
  'pulsepay-web', 'src', 'components', 'brand', 'AssistMark.tsx',
);

const mobile = fs.readFileSync(MOBILE, 'utf8');
const web = fs.readFileSync(WEB, 'utf8');

function paths(source: string): string[] {
  return [...source.matchAll(/d="([^"]+)"/g)].map((m) => m[1].replace(/\s+/g, ' ').trim());
}

describe('the mobile support mark matches the web one', () => {
  it('draws the same three paths, in the same order', () => {
    const m = paths(mobile);
    const w = paths(web);
    expect(m.length).toBe(3);
    expect(m).toEqual(w);
  });

  it('uses the same 24-unit grid, so the strokes land in the same places', () => {
    expect(mobile).toContain('viewBox="0 0 24 24"');
    expect(web).toContain('viewBox="0 0 24 24"');
  });

  it('defaults to the same stroke weight', () => {
    expect(mobile).toContain('strokeWidth = 1.75');
    expect(web).toContain('strokeWidth = 1.75');
  });

  it('is stroked and never filled, on both platforms', () => {
    expect(mobile).toContain('fill="none"');
    expect(web).toContain('fill="none"');
  });

  it('keeps the pulse stroke slightly lighter than the brackets', () => {
    expect(mobile).toMatch(/opacity=\{0\.9\}/);
    expect(web).toMatch(/opacity="0\.9"/);
  });
});

describe('the assistant no longer wears a stock chat glyph', () => {
  const chat = fs.readFileSync(
    path.join(import.meta.dirname, '..', '..', 'app', 'support', 'chat.tsx'),
    'utf8',
  );

  it('renders the mark wherever the assistant speaks, and nowhere else', () => {
    expect([...chat.matchAll(/<AssistMark/g)]).toHaveLength(4);
    expect(chat).toMatch(/name="user"/);
  });

  it('has no message-circle left anywhere on the screen', () => {
    expect(chat).not.toContain('message-circle');
  });
});
