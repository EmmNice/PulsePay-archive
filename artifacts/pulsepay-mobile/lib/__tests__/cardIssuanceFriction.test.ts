/**
 * Creating a card should not ask for anything the customer has already given.
 *
 * ## The two defects this pins
 *
 * **1. The address was collected and thrown away.** Tier 2 asks for a full residential
 * address and a utility bill proving it, then persisted none of it. So a verified customer
 * opened Create Card, was told their profile was incomplete, and was sent to a *different*
 * screen to retype what they had just typed. The server side of that fix is asserted in
 * `tier2-address-and-postcode.test.ts`; this file covers the two client halves — that both
 * wizards collect the postcode, and that the card screen asks for it in place rather than
 * navigating away when it is the only thing outstanding.
 *
 * **2. Four of the five eligibility codes were unhandled.** `create-card.tsx` checked only
 * `CARD_DETAILS_REQUIRED`. `ISSUER_KYC_PENDING`, `ISSUER_CUSTOMER_MISSING`,
 * `ISSUER_KYC_REJECTED` and `ISSUER_NOT_CONFIGURED` all fell through `blocked`, so the CTA
 * stayed live: the customer read "Create USD Card — ₦2,500", tapped it, confirmed the
 * charge, and got a generic failure from a route that had already ruled them ineligible.
 * Nothing was debited — the gate runs before the fee — but nothing explained it either, so
 * the reasonable reading was that the app was broken and the reasonable next step was to try
 * again.
 *
 * The tests are on the source text because the alternative is mounting a screen with six
 * react-query subscriptions, a router and a haptics module; what is under test here is which
 * states the screen distinguishes, and that is legible from the source.
 */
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

/** Comments stripped: the docblocks quote the codes and rules being asserted. */
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const CREATE = codeOnly(read('app/create-card.tsx'));

/* ── 1. Both wizards collect the postcode ──────────────────────────────────────── */

describe('the postcode is collected on the Tier 2 address step', () => {
  it('the mobile wizard renders an input bound to the draft field', () => {
    const identity = codeOnly(read('app/kyc/identity.tsx'));
    const residence = identity.slice(identity.indexOf("step === 'residence'"));
    expect(residence).toContain('value={draft.postalCode}');
    expect(residence).toContain("set('postalCode'");
  });

  it('accepts digits only, capped at six', () => {
    const identity = codeOnly(read('app/kyc/identity.tsx'));
    // Typing a letter into a numeric field should do nothing rather than produce a value the
    // validator then rejects.
    expect(identity).toContain("t.replace(/[^0-9]/g, '').slice(0, 6)");
    expect(identity).toContain('maxLength={6}');
  });

  it('explains itself, because no Nigerian bank has ever asked for one', () => {
    const identity = read('app/kyc/identity.tsx');
    expect(identity).toMatch(/not your street/i);
    /*
     * The reason, in PulsePay's own voice.
     *
     * This asserted "card provider requires it". The requirement is real, but naming a supplier as
     * the party imposing it was part of the reported "don't make us look like third party … use a
     * tier one bank wording" — a bank states its own requirements. The property being tested is
     * unchanged: the field must say WHY it is being asked for, because a Nigerian customer has no
     * prior reason to expect a postcode. See `firstPersonBankVoice.test.ts`.
     */
    expect(identity).toMatch(/required to issue a card/i);
  });

  it('sends it OUTSIDE the 9PSB document bundle', () => {
    /*
     * The whole safety property. `documents` is relayed to 9PSB verbatim and 9PSB has no
     * postcode field; a key added there to satisfy the card issuer risks a rejection on the
     * wallet upgrade, which gates the naira wallet and not just cards.
     */
    const identity = codeOnly(read('app/kyc/identity.tsx'));
    const call = identity.slice(identity.indexOf('kycApi.tier2({'));
    /*
     * Bounded on `onMutate`, the next mutation option. `'}),'` looked like the end of the
     * call but matches earlier, inside `? { idExpiryDate: … } : {}),` — truncating the window
     * before the fields under test and failing for the wrong reason.
     */
    const body = call.slice(0, call.indexOf('onMutate'));
    expect(body).toContain('postalCode: draft.postalCode.trim()');
    expect(body).toContain('documents: buildTier2Documents(draft)');
    // The order matters only in that the postcode must be a sibling of `documents`, not a
    // member of it — which is what this asserts.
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
    /*
     * Not optional politeness. `validateTier2Step` is shared, so a web build without this
     * input would block Continue with an error pointing at a field that is not on the page —
     * an unfixable dead end, which is worse than the missing field it replaced.
     */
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

/* ── 2. The card screen asks for it in place ───────────────────────────────────── */

describe('the card screen prompts for a lone missing postcode', () => {
  it('recognises the postcode as the ONLY gap, rather than any gap', () => {
    /*
     * Conditioned on an exact single-element list. A customer missing a street or a state
     * needs the full form, and prompting for one guessed field at a time would be worse than
     * the trip they were already making.
     */
    expect(CREATE).toContain("missingDetails.length === 1 && missingDetails[0] === 'postalCode'");
  });

  it('opens the prompt instead of navigating away in that case', () => {
    /*
     * Anchored FORWARD from the block's opening condition rather than backwards from its
     * testID by a character count. A negative offset from a marker inside the block lands in
     * whatever precedes it — here the tier notice — so the window tested the wrong element.
     */
    const notice = CREATE.slice(CREATE.indexOf('{needsDetails && ('));
    const block = notice.slice(0, notice.indexOf('</TouchableOpacity>'));
    expect(block).toContain('testID="notice-card-details-required"');
    expect(block).toContain('postcodeIsTheOnlyGap');
    expect(block).toContain('setPostcodeOpen(true)');
    // And still routes to the full form when more is missing.
    expect(block).toContain("router.push('/onboarding/profile')");
  });

  it('validates with the shared predicate before spending a request', () => {
    expect(CREATE).toContain('isValidNigerianPostcode(postcode)');
    expect(CREATE).toContain("api.post('/api/cards/postal-code'");
  });

  it('starts the field EMPTY — nothing is prefilled from the state', () => {
    /*
     * The rejected shortcut, asserted as absent. A prefilled code gets accepted rather than
     * read, so "confirm this suggestion" launders our guess into the customer's assertion
     * without adding accuracy — and the value goes to a licensed issuer as a statement about
     * where they live.
     */
    expect(CREATE).toContain("const [postcode, setPostcode] = useState('')");
    expect(CREATE).not.toMatch(/["']100001["']\s*[,)]/);
    const stateMap = /(LAGOS|Lagos)\s*:\s*['"]\d{6}['"]/;
    expect(CREATE).not.toMatch(stateMap);
  });

  it('re-asks the server rather than assuming the postcode made them eligible', () => {
    /*
     * Saving the postcode clears the missing-details gate; the NEXT gate is the issuer's own
     * verdict, which the server has only just been asked to fetch. Invalidating lets the
     * screen move to the polling "setting up" state on its own.
     */
    const save = CREATE.slice(CREATE.indexOf('const savePostcode'));
    expect(save.slice(0, 1200)).toContain("invalidateQueries({ queryKey: ['cards-eligibility'] })");
  });

  it('offers a way out, so the prompt is not a trap', () => {
    expect(CREATE).toContain('Not now');
  });
});

/* ── 3. Every eligibility code now reaches the customer ────────────────────────── */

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
    /*
     * The actual bug. `blocked` gated the button, and these states were not in it — so the
     * screen took a tap and a confirmation for a card the server had already refused.
     */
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
    /*
     * The profile is registered by a background sweep, so this resolves without anything
     * happening on the screen. Without a poll the customer has to leave and come back to find
     * out. The `false` return matters as much as the interval: a settled screen must stop
     * asking, and returning `undefined` would leave it polling forever.
     */
    const q = CREATE.slice(CREATE.indexOf("queryKey: ['cards-eligibility', currency]"));
    const block = q.slice(0, q.indexOf('});'));
    expect(block).toContain('refetchInterval');
    expect(block).toContain('5_000');
    expect(block).toContain(': false');
  });

  it('does not invite a tap on the pending notice', () => {
    /*
     * There is nothing for the customer to do, and a chevron on a row that goes nowhere
     * invites exactly the tapping this notice exists to prevent — so it is a View, not a
     * TouchableOpacity.
     */
    // Forward from its own condition, bounded by the start of the next block.
    const notice = CREATE.slice(CREATE.indexOf('{issuerPending && ('));
    const block = notice.slice(0, notice.indexOf('{issuerRefused'));
    expect(block).toContain('testID="notice-issuer-pending"');
    expect(block).not.toContain('TouchableOpacity');
    expect(block).not.toContain('chevron-right');
  });

  it('prefers the server message for a refusal', () => {
    // Only the server knows which of the two codes fired and why.
    const notice = CREATE.slice(CREATE.indexOf('testID="notice-issuer-refused"'));
    expect(notice.slice(0, 700)).toContain('detailsQ.data?.message');
  });
});

/* ── 4. The tier gate is unchanged ─────────────────────────────────────────────── */

describe('cards still require Tier 2', () => {
  it('the client mirror is still 2, matching the server', () => {
    expect(CREATE).toContain('const MIN_CARD_TIER = 2');
    expect(CREATE).toContain('tier < MIN_CARD_TIER');
  });

  it('eligibility is only asked once the tier is known and sufficient', () => {
    // Asking below the threshold would surface an issuer state to somebody whose real blocker
    // is verification, which is a more confusing answer than the tier notice.
    expect(CREATE).toContain('enabled: tierKnown && tier >= MIN_CARD_TIER');
  });
});

/* ── 5. The validator itself ───────────────────────────────────────────────────── */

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
