/**
 * The two support marks must stay one logo.
 *
 * There is no shared component package between the clients, so `components/brand/AssistMark.tsx`
 * is a hand-copy of the web `PulseAssistMark`. A copy that nothing checks is just two files that
 * used to agree — the same failure this repo already documents for `lib/changeRequestLogic.ts`.
 *
 * The path data is the logo. If a stroke is nudged on one platform and not the other, the
 * assistant has two different faces depending on where the customer opened it, which is exactly
 * what replacing the stock speech bubble was meant to stop.
 */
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

/** Every `d="…"` in a file, in order. */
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
    // A fill would turn the two open brackets into a blob at bubble size.
    expect(mobile).toContain('fill="none"');
    expect(web).toContain('fill="none"');
  });

  it('keeps the pulse stroke slightly lighter than the brackets', () => {
    // The third path is the heartbeat; at full weight it competes with the brackets.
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
    /*
     * Three places now: a message from the assistant, the greeting shown before a conversation has
     * any turns, and the pending state before a reply arrives. It was two — the greeting used to be
     * a fabricated message injected into local state, and the thread is now server-held, so the
     * greeting is an empty-list placeholder instead.
     *
     * An AGENT's bubble deliberately does not wear it: a person is not the assistant, and using the
     * same mark for both would tell the customer a human reply came from a model.
     */
    expect([...chat.matchAll(/<AssistMark/g)]).toHaveLength(3);
    // The agent avatar is a person glyph, in the success colour.
    expect(chat).toMatch(/name="user"/);
  });

  it('has no message-circle left anywhere on the screen', () => {
    expect(chat).not.toContain('message-circle');
  });
});
