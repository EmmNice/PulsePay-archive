import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { QUICK_HELP, QUICK_HELP_TABS, quickHelpFor } from '../supportQuickHelp';

const MOBILE = path.join(__dirname, '..', '..');

describe('the quick-help list', () => {
  it('is short enough to actually be read', () => {
    expect(QUICK_HELP.length).toBeGreaterThanOrEqual(3);
    expect(QUICK_HELP.length).toBeLessThanOrEqual(8);
  });

  it('has no office-address entry', () => {
    const text = JSON.stringify(QUICK_HELP).toLowerCase();
    expect(text).not.toContain('office');
    expect(text).not.toContain('address');
    expect(text).not.toContain('branch');
  });

  it('phrases every entry as a customer would ask it', () => {
    for (const item of QUICK_HELP) {
      expect(item.question.length).toBeGreaterThan(10);
      expect(item.question).toMatch(/^[A-Z]/);
    }
  });

  it('has unique ids, since they are testIDs and React keys', () => {
    const ids = QUICK_HELP.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('files every entry under at least one tab', () => {
    for (const item of QUICK_HELP) {
      expect(item.groups.length, item.id).toBeGreaterThan(0);
    }
  });
});

describe('the panel tabs', () => {
  it('every tab has at least one question under it', () => {
    for (const tab of QUICK_HELP_TABS) {
      expect(quickHelpFor(tab.id).length, tab.id).toBeGreaterThan(0);
    }
  });

  it('a group only returns items that declare it', () => {
    for (const tab of QUICK_HELP_TABS) {
      for (const item of quickHelpFor(tab.id)) {
        expect(item.groups).toContain(tab.id);
      }
    }
  });

  it('leads with Hot issues', () => {
    expect(QUICK_HELP_TABS[0]?.id).toBe('hot');
  });
});

describe('it is a FAQ — every question has an answer', () => {
  it('gives each question a non-trivial answer', () => {
    for (const item of QUICK_HELP) {
      expect(item.answer.trim().length, item.id).toBeGreaterThan(20);
    }
  });

  it('does not navigate away — answers are read in place, escalation is via live chat', () => {
    const text = JSON.stringify(QUICK_HELP).toLowerCase();
    expect(text).not.toContain('http');
  });
});

describe('the support screen renders the admin-managed notice, not a hardcoded card', () => {
  const source = fs
    .readFileSync(path.join(MOBILE, 'app', 'support', 'index.tsx'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');

  it('uses the banner component with the support placement', () => {
    expect(source).toMatch(/<PromoBanner\s+placement="support"/);
  });

  it('has no hardcoded maintenance copy', () => {
    expect(source.toLowerCase()).not.toContain('scheduled maintenance');
    expect(source.toLowerCase()).not.toContain('under maintenance');
  });

  it('lays the topic grid out three across, wide enough for a real category label', () => {
    expect(source).toMatch(/width:\s*'31\.5%'/);
    expect(source).not.toMatch(/width:\s*'48\.5%'/);
  });

  it('gives every topic tile an icon, with a fallback for an unknown category', () => {
    expect(source).toContain('categoryIcon(c.id, c.label)');
    expect(source).not.toMatch(/width:\s*'48\.5%'/);
  });

  it('still credits the assistant', () => {
    expect(source).toContain('Powered by PulseAssist');
  });
});
