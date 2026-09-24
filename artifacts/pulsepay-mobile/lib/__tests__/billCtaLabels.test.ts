import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const MOBILE = path.join(__dirname, '..', '..');
const code = (rel: string) =>
  fs
    .readFileSync(path.join(MOBILE, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');

const DATA = code('app/data-plans.tsx');
const BROADBAND = code('app/broadband.tsx');
const ELECTRICITY = code('app/electricity.tsx');
const CABLE = code('app/cable.tsx');

describe('no commit button carries a package name', () => {
  it('the data button no longer appends the bundle', () => {
    expect(DATA).not.toMatch(/Pay ₦\$\{[^}]*\}[^`]*\$\{chosenPlan\.size\}/);
  });

  it('the bundle is still named, in the caption under the button', () => {
    expect(DATA).toMatch(/\{chosenPlan\.size\} · \{chosenPlan\.validity\}/);
    expect(DATA).toMatch(/numberOfLines=\{2\}/);
  });
});

describe('every bill screen states the charge', () => {
  it('data and broadband state the amount', () => {
    for (const [name, src] of [
      ['data', DATA],
      ['broadband', BROADBAND],
    ] as const) {
      expect(src, name).toMatch(/`Pay ₦\$\{/);
    }
  });

  it('electricity and cable state the total when the fee is known', () => {
    for (const [name, src] of [
      ['electricity', ELECTRICITY],
      ['cable', CABLE],
    ] as const) {
      expect(src, name).toMatch(
        /payableTotal !== null\s*\?\s*`Pay ₦\$\{payableTotal\.toLocaleString\(\)\}`/,
      );
    }
  });

  it('and says SCHEDULE, not pay, when nothing is being charged today', () => {
    for (const [name, src] of [
      ['electricity', ELECTRICITY],
      ['cable', CABLE],
    ] as const) {
      expect(src, name).toContain('scheduleOnly');
      expect(src, name).toMatch(/scheduleOnly\s*\?[\s\S]*?`Schedule ₦\$\{/);
      const at = src.indexOf('scheduleOnly');
      expect(at, name).toBeGreaterThan(-1);
    }
  });

  it('states no figure on the schedule button until there is one', () => {
    expect(ELECTRICITY).toMatch(/parseFloat\(amount \|\| '0'\) > 0/);
    expect(ELECTRICITY).toContain("'Enter an amount to schedule'");
    expect(CABLE).toMatch(/planAmount > 0/);
    expect(CABLE).toContain("'Select a package to schedule'");
  });

  it('routes a schedule past the checkout sheet entirely', () => {
    for (const [name, src] of [
      ['electricity', ELECTRICITY],
      ['cable', CABLE],
    ] as const) {
      const at = src.indexOf('const handlePay');
      const body = src.slice(at, src.indexOf('};', at));
      expect(body, name).toContain('if (scheduleOnly)');
      expect(
        body.indexOf('setScheduleStep(\'pin\')'),
        `${name}: the schedule branch must return before the review sheet`,
      ).toBeLessThan(body.indexOf('setReviewOpen(true)'));
    }
  });

  it('and neither claims a figure it cannot stand behind', () => {
    for (const [name, src] of [
      ['electricity', ELECTRICITY],
      ['cable', CABLE],
    ] as const) {
      const memo = src.slice(src.indexOf('const payableTotal'), src.indexOf('const payableTotal') + 400);
      expect(memo, name).toMatch(/if \(!canQuoteTotal\(utilityFee\.fee\)\) return null;/);
      expect(memo, name).toMatch(/utilityCharge\(/);
    }
  });

  it('still posts the BASE amount, never the fee-inclusive total', () => {
    expect(CABLE).toMatch(/amount:\s*String\(planAmount\)/);
    expect(CABLE).not.toMatch(/amount:\s*String\(payableTotal/);

    expect(ELECTRICITY).toMatch(/amount:\s*(String\()?am(oun)?t/);
    expect(ELECTRICITY).not.toMatch(/amount:\s*(String\()?payableTotal/);
  });
});
