import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildTier2Documents,
  emptyTier2Draft,
  isValidNigerianPostcode,
  validateTier2Step,
} from '@workspace/kyc-tier2';

const read = (relative: string) => readFileSync(join(__dirname, '..', '..', relative), 'utf8');

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const CREATE = codeOnly(read('app/create-card.tsx'));

describe('the postcode is collected on the Tier 2 address step', () => {
  it('the mobile wizard renders an input bound to the draft field', () => {
    const identity = codeOnly(read('app/kyc/identity.tsx'));
    const residence = identity.slice(identity.indexOf("step === 'residence'"));
    expect(residence).toContain('value={draft.postalCode}');
    expect(residence).toContain("set('postalCode'");
  });

  it('accepts digits only, capped at six', () => {
    const identity = codeOnly(read('app/kyc/identity.tsx'));
    expect(identity).toContain("t.replace(/[^0-9]/g, '').slice(0, 6)");
    expect(identity).toContain('maxLength={6}');
  });

  it('explains itself, because no Nigerian bank has ever asked for one', () => {
    const identity = read('app/kyc/identity.tsx');
    expect(identity).toMatch(/not your street/i);
    expect(identity).toMatch(/required to issue a card/i);
  });

  it('sends it OUTSIDE the 9PSB document bundle', () => {
    const identity = codeOnly(read('app/kyc/identity.tsx'));
    const call = identity.slice(identity.indexOf('kycApi.tier2({'));
    const body = call.slice(0, call.indexOf('onMutate'));
    expect(body).toContain('postalCode: draft.postalCode.trim()');
    expect(body).toContain('documents: buildTier2Documents(draft)');
    expect(body).not.toMatch(/documents:\s*\{[^}]*postalCode/);
  });

  it('the builder it calls still produces no postcode', () => {
    const docs = buildTier2Documents({
      ...emptyTier2Draft(),
      postalCode: '101241',
      state: 'Lagos',
      city: 'Victoria Island',
    }) as unknown as Record<string, unknown>;
    expect(docs).not.toHaveProperty('postalCode');
    expect(Object.values(docs)).not.toContain('101241');
  });

  it('the web wizard collects it too, since both share the validator', () => {
    const web = codeOnly(
      readFileSync(
        join(__dirname, '..', '..', '..', 'pulsepay-web', 'src', 'features', 'kyc', 'Tier2Wizard.tsx'),
        'utf8',
      ),
    );
    expect(web).toContain('value={draft.postalCode}');
    expect(web).toContain('data-testid="input-postal-code"');
    expect(web).toContain('postalCode: draft.postalCode.trim()');
  });
});

describe('the card screen prompts for a lone missing postcode', () => {
  it('recognises the postcode as the ONLY gap, rather than any gap', () => {
    expect(CREATE).toContain("missingDetails.length === 1 && missingDetails[0] === 'postalCode'");
  });

  it('opens the prompt instead of navigating away in that case', () => {
    const notice = CREATE.slice(CREATE.indexOf('{needsDetails && ('));
    const block = notice.slice(0, notice.indexOf('</TouchableOpacity>'));
    expect(block).toContain('testID="notice-card-details-required"');
    expect(block).toContain('postcodeIsTheOnlyGap');
    expect(block).toContain('setPostcodeOpen(true)');
    expect(block).toContain("router.push('/onboarding/profile')");
  });

  it('validates with the shared predicate before spending a request', () => {
    expect(CREATE).toContain('isValidNigerianPostcode(postcode)');
    expect(CREATE).toContain("api.post('/api/cards/postal-code'");
  });

  it('starts the field EMPTY — nothing is prefilled from the state', () => {
    expect(CREATE).toContain("const [postcode, setPostcode] = useState('')");
    expect(CREATE).not.toMatch(/["']100001["']\s*[,)]/);
    const stateMap = /(LAGOS|Lagos)\s*:\s*['"]\d{6}['"]/;
    expect(CREATE).not.toMatch(stateMap);
  });

  it('re-asks the server rather than assuming the postcode made them eligible', () => {
    const save = CREATE.slice(CREATE.indexOf('const savePostcode'));
    expect(save.slice(0, 1200)).toContain("invalidateQueries({ queryKey: ['cards-eligibility'] })");
  });

  it('offers a way out, so the prompt is not a trap', () => {
    expect(CREATE).toContain('Not now');
  });
});

describe('the screen distinguishes waiting from refused', () => {
  it('treats a pending issuer verdict as pending', () => {
    expect(CREATE).toContain("issuerCode === 'ISSUER_KYC_PENDING'");
    expect(CREATE).toContain("issuerCode === 'ISSUER_CUSTOMER_MISSING'");
  });

  it('treats a refusal as a refusal', () => {
    expect(CREATE).toContain("issuerCode === 'ISSUER_KYC_REJECTED'");
    expect(CREATE).toContain("issuerCode === 'ISSUER_NOT_CONFIGURED'");
  });

  it('blocks the CTA for all of them', () => {
    const line = CREATE.split('\n').find((l) => l.includes('const blocked ='));
    const decl = CREATE.slice(CREATE.indexOf('const blocked ='));
    const expr = decl.slice(0, decl.indexOf(';'));
    expect(line ?? expr).toBeTruthy();
    expect(expr).toContain('issuerPending');
    expect(expr).toContain('issuerRefused');
    expect(expr).toContain('needsDetails');
    expect(expr).toContain('needsTier');
  });

  it('labels the button with what is happening, not with a price', () => {
    const cta = CREATE.slice(CREATE.indexOf('const ctaLabel'));
    const body = cta.slice(0, cta.indexOf('};'));
    expect(body).toContain('Setting up your card profile');
    expect(body).toContain('Card profile needs attention');
    expect(body).toContain('Add your postcode to continue');
  });

  it('polls while pending, and stops once it is not', () => {
    const q = CREATE.slice(CREATE.indexOf("queryKey: ['cards-eligibility', currency]"));
    const block = q.slice(0, q.indexOf('});'));
    expect(block).toContain('refetchInterval');
    expect(block).toContain('5_000');
    expect(block).toContain(': false');
  });

  it('does not invite a tap on the pending notice', () => {
    const notice = CREATE.slice(CREATE.indexOf('{issuerPending && ('));
    const block = notice.slice(0, notice.indexOf('{issuerRefused'));
    expect(block).toContain('testID="notice-issuer-pending"');
    expect(block).not.toContain('TouchableOpacity');
    expect(block).not.toContain('chevron-right');
  });

  it('prefers the server message for a refusal', () => {
    const notice = CREATE.slice(CREATE.indexOf('testID="notice-issuer-refused"'));
    expect(notice.slice(0, 700)).toContain('detailsQ.data?.message');
  });
});

describe('cards still require Tier 2', () => {
  it('the client mirror is still 2, matching the server', () => {
    expect(CREATE).toContain('const MIN_CARD_TIER = 2');
    expect(CREATE).toContain('tier < MIN_CARD_TIER');
  });

  it('eligibility is only asked once the tier is known and sufficient', () => {
    expect(CREATE).toContain('enabled: tierKnown && tier >= MIN_CARD_TIER');
  });
});

describe('postcode validation is shared, not duplicated per client', () => {
  it('agrees with the server on real and junk values', () => {
    expect(isValidNigerianPostcode('100001')).toBe(true);
    expect(isValidNigerianPostcode('101241')).toBe(true);
    expect(isValidNigerianPostcode('000000')).toBe(false);
    expect(isValidNigerianPostcode('12345')).toBe(false);
  });

  it('is imported through the local re-export, like every other screen', () => {
    expect(CREATE).toContain("from '@/lib/kycTier2'");
    expect(CREATE).not.toContain("from '@workspace/kyc-tier2'");
  });

  it('blocks the residence step until it is valid', () => {
    const base = {
      ...emptyTier2Draft(),
      houseNumber: '14B',
      streetName: 'Adeola Odeku Street',
      nearestLandmark: 'Opposite Zenith Bank',
      city: 'Victoria Island',
      state: 'Lagos',
      localGovernment: 'Eti Osa',
      pep: 'false',
      images: { utilityBill: { base64: 'x', bytes: 1 } as any },
    };
    expect(validateTier2Step('residence', { ...base, postalCode: '' }).valid).toBe(false);
    expect(validateTier2Step('residence', { ...base, postalCode: '00000' }).valid).toBe(false);
    expect(validateTier2Step('residence', { ...base, postalCode: '101241' }).valid).toBe(true);
  });
});
