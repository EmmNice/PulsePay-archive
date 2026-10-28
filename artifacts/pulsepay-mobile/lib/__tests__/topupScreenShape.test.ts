import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const codeOnly = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const DATA = codeOnly(read('app/data-plans.tsx'));
const AIRTIME = codeOnly(read('app/airtime.tsx'));
const BAR = codeOnly(read('components/PhoneBillerBar.tsx'));

describe('airtime screen, laid out like the reference app', () => {
  const SRC = AIRTIME;
  it('leads with the most recent numbers, the customer\'s own first', () => {
    expect(SRC).toContain('Most Recent');
    expect(SRC).toContain("label: 'My Number'");
    expect(SRC).toContain('recentRecipients(');
    expect(SRC).toContain('exclude: myPhone');
  });

  it('asks for the number with Choose Contact beside the label', () => {
    expect(SRC).toContain('Phone Number');
    expect(SRC).toContain('Choose Contact');
    expect(SRC).toContain('pickContactPhone');
  });

  it('offers the four networks as tiles, detected from the number but correctable', () => {
    expect(SRC).toContain('Choose Network');
    expect(SRC).toContain('NETWORKS.map((n)');
    expect(SRC).toContain('detectNetwork(');
    expect(SRC).toContain('onPress={() => setNetwork(n.id)}');
  });
});

describe.each([
  ['data', DATA, 'data'],
])('%s screen', (_name, SRC, prefix) => {
  it('asks for the number and the network in ONE bar, number-led', () => {
    expect(SRC).toContain('<PhoneBillerBar');
    expect(SRC).toContain('label="Phone number"');
    expect(SRC).not.toContain('styles.networkRow');
  });

  it('offers the customer their own number, and their recent ones', () => {
    expect(SRC).toContain('myPhone.length === 11');
    expect(SRC).toContain('recentRecipients(');
    expect(SRC).toMatch(/recents=\{\[/);
  });

  it("excludes the customer's own number from the recent list", () => {
    expect(SRC).toContain('exclude: myPhone');
  });

  it('formats a recent number in groups, so a wrong digit is findable', () => {
    expect(BAR).toContain('formatNgPhone(');
  });

  it('still detects the network from the number as it is typed', () => {
    expect(SRC).toContain('detectNetwork(');
  });

  it('lets the customer override a wrongly detected network', () => {
    expect(SRC).toContain('onSelectBiller');
    expect(SRC).toContain('billerOptions');
    expect(BAR).toContain('testID="phonebar-biller"');
    expect(BAR).toContain('phonebar-biller-sheet');
  });

  it('says where the network came from, rather than presenting a guess as fact', () => {
    expect(SRC).toMatch(/detected=\{/);
    expect(BAR).toContain('detected from the number');
  });
});

describe('the data screen shows plans without asking to be told twice', () => {
  it('drops the "enter a number to see plans" placeholder', () => {
    expect(DATA).not.toContain('Enter the full phone number to see the plans');
  });

  it('keeps the provider override, which is what is right about a ported number', () => {
    expect(DATA).toContain('providerNetwork');
  });
});

describe('the amount is on the button', () => {
  it('names the price on the commit action', () => {
    expect(DATA).toContain('`Pay ₦${(chosenPlan.payable ?? chosenPlan.price).toLocaleString()}');
  });

  it('pins the commit action in a sticky bar, not the tail of the scroll list', () => {
    expect(DATA).toContain('styles.ctaBar');
    expect(DATA.indexOf('styles.ctaBar')).toBeGreaterThan(DATA.indexOf('</ScrollView>'));
  });

  it('does not also render the old duplicate summary strip', () => {
    expect(DATA).not.toContain('styles.summaryAmount');
    expect(DATA).not.toContain('styles.summaryText');
  });

  it('still says what is being bought, under the button', () => {
    expect(DATA).toContain('styles.ctaCaption');
    expect(DATA).toContain('chosenPlan.size');
  });
});

describe('what the reorder must not have broken', () => {
  it('the data screen still prices from the provider catalogue, not the client', () => {
    expect(DATA).toMatch(/api\.post(<[^>]*>)?\('\/api\/data\/topup'/);

    const callAt = DATA.search(/api\.post(<[^>]*>)?\('\/api\/data\/topup'/);
    expect(callAt).toBeGreaterThan(-1);
    const args = DATA.slice(callAt, DATA.indexOf('});', callAt) + 3);
    expect(args, 'the data topup call must not send a client-computed amount').not.toMatch(
      /\bamount\b\s*:/,
    );
  });

  it('every bill screen reports the provider verdict rather than assuming success', () => {
    for (const SRC of [DATA, AIRTIME]) {
      expect(SRC).toContain('describePurchaseOutcome(');
      expect(SRC).toContain('PurchaseResult');
      expect(SRC).not.toMatch(/setSuccess\(true\)\s*;/);
    }
  });

  it('fires the success haptic only behind the celebrate guard', () => {
    for (const SRC of [DATA, AIRTIME]) {
      const guard = SRC.indexOf('shouldCelebrate(');
      const haptic = SRC.search(/Haptics\.notificationAsync\([^)]*Success\)/);
      expect(guard).toBeGreaterThan(-1);
      expect(haptic).toBeGreaterThan(guard);
      expect(haptic - guard).toBeLessThan(120);
    }
  });

  it('both screens still step up for a PIN before spending', () => {
    for (const SRC of [DATA, AIRTIME]) {
      expect(SRC).toContain('CheckoutSheet');
      expect(SRC).toMatch(/onAuthorize=\{\(pin\) => void submitPurchase\(pin\)\}/);
      expect(SRC).toMatch(/onBiometricAuthorized=/);
    }
  });

  it('both screens still handle a debit with no answer', () => {
    for (const SRC of [DATA, AIRTIME]) {
      expect(SRC).toContain('isIndeterminateOutcome(');
      expect(SRC).not.toContain('isTransportFailure(');
      expect(SRC).toContain('UnconfirmedDebit');
    }
  });

  it('the data screen still refuses to show plans it cannot honour', () => {
    expect(DATA).toContain('Data plans unavailable');
    expect(DATA).toContain("catalogueQ.data?.available");
  });

  it('the data screen still groups plans by duration — now as a filter inside the sheet', () => {
    const sheet = read('components/DataBundleSheet.tsx');
    expect(DATA).toContain('buckets={buckets}');
    expect(sheet).toContain('buckets');
    expect(sheet).toMatch(/label:\s*'All'/);
    expect(sheet).toMatch(/p\.bucket === filter/);
  });
});
