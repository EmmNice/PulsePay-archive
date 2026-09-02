/**
 * Business (KYB) onboarding rules on the device.
 *
 * These mirror the server's, and the value is speed of feedback: a customer is
 * told "Director 2 needs a valid email" while they are still looking at the field,
 * rather than after a round trip. The server revalidates everything, so a
 * disagreement here costs a wasted request, not a bad application.
 *
 * Three things are worth more than they look:
 *
 * 1. **Dates are parsed, not pattern-matched.** Every rejected value in the date
 *    block below satisfies /^\d{4}-\d{2}-\d{2}$/, including "9999-99-99" and
 *    "2000-02-31" — which a naive `new Date` silently turns into 2 March.
 *
 * 2. **One error at a time, in screen order.** A form that lights up eight fields
 *    reads as a wall of failure. The assertions pin the ORDER, so the customer is
 *    always sent backwards to the first problem, never forwards past it.
 *
 * 3. **TIN is required.** It was optional server-side, and both the 9PSB corporate
 *    submission and QR merchant registration refuse without it — so an application
 *    could be approved, grant business limits, and dead-end at both.
 */
import { describe, it, expect } from 'vitest';
import {
  BUSINESS_TYPES,
  DOCUMENT_KINDS,
  INDUSTRIAL_SECTORS,
  directorName,
  emptyBusinessDraft,
  isValidNigerianPhone,
  missingRequiredDocuments,
  normaliseDateInput,
  statusCopy,
  validateCompanyDetails,
  validateDirector,
  validateDraft,
  type BusinessDraft,
  type DirectorDraft,
} from '../business';

const company = (over: Partial<BusinessDraft> = {}): BusinessDraft => ({
  ...emptyBusinessDraft(),
  businessName: 'Indaboski Agency Ltd',
  registrationNumber: 'RC1234567',
  tin: '12345678-0001',
  businessType: 'LTD',
  industrialSector: 'Technology',
  businessAddress: '12 Marina Road, Lagos Island, Lagos',
  businessEmail: 'accounts@indaboski.ng',
  businessPhone: '08031234567',
  contactPersonFirstName: 'Ada',
  contactPersonLastName: 'Okafor',
  ...over,
});

const director = (over: Partial<DirectorDraft> = {}): DirectorDraft => ({
  firstName: 'Ada',
  lastName: 'Okafor',
  address: '12 Marina Road, Lagos',
  gender: 'female',
  dateOfBirth: '1985-04-12',
  email: 'ada@indaboski.ng',
  phoneNo: '08031234567',
  bankVerificationNumber: '22222222222',
  role: 'Managing Director',
  ...over,
});

describe('company details', () => {
  it('accepts a complete company', () => {
    expect(validateCompanyDetails(company())).toBeNull();
  });

  it('requires a TIN', () => {
    // The gap that made a business approvable and then useless.
    const err = validateCompanyDetails(company({ tin: '' }));
    expect(err?.field).toBe('tin');
    expect(err?.message).toMatch(/tax identification/i);
  });

  it.each([
    ['businessName', { businessName: '' }],
    ['registrationNumber', { registrationNumber: '  ' }],
    ['businessType', { businessType: '' }],
    ['industrialSector', { industrialSector: '' }],
    ['businessAddress', { businessAddress: '' }],
    ['businessEmail', { businessEmail: 'not-an-email' }],
    ['businessPhone', { businessPhone: '0803' }],
  ])('requires a valid %s', (field, over) => {
    expect(validateCompanyDetails(company(over))?.field).toBe(field);
  });

  it('requires both halves of the contact person name', () => {
    expect(validateCompanyDetails(company({ contactPersonLastName: '' }))?.field).toBe('contactPerson');
    expect(validateCompanyDetails(company({ contactPersonFirstName: '' }))?.field).toBe('contactPerson');
  });

  it('reports the FIRST problem in screen order', () => {
    /*
     * Everything is blank. The answer must be the field nearest the top of the
     * form, so the customer is sent backwards to it rather than being shown the
     * last failure in the function.
     */
    const err = validateCompanyDetails(emptyBusinessDraft());
    expect(err?.field).toBe('businessName');
  });

  it('accepts a missing registration date but rejects an impossible one', () => {
    expect(validateCompanyDetails(company({ incorporationDate: '' }))).toBeNull();
    expect(validateCompanyDetails(company({ incorporationDate: '2020-06-15' }))).toBeNull();
    expect(validateCompanyDetails(company({ incorporationDate: '2020-13-45' }))?.field).toBe('incorporationDate');
  });
});

describe('a director carries everything 9PSB demand', () => {
  it('accepts a complete director', () => {
    expect(validateDirector(director())).toBeNull();
  });

  it.each([
    ['firstName', { firstName: '' }],
    ['lastName', { lastName: '' }],
    ['gender', { gender: '' }],
    ['address', { address: '' }],
    ['email', { email: 'nope' }],
    ['phoneNo', { phoneNo: '123' }],
    ['bankVerificationNumber', { bankVerificationNumber: '1234' }],
  ])('requires a valid %s', (field, over) => {
    expect(validateDirector(director(over))?.field).toBe(field);
  });

  it('requires a BVN of exactly 11 digits, ignoring separators', () => {
    expect(validateDirector(director({ bankVerificationNumber: '222-2222-2222' }))).toBeNull();
    expect(validateDirector(director({ bankVerificationNumber: '222222222221' }))?.field).toBe(
      'bankVerificationNumber',
    );
  });

  it('rejects a director who is under 18 or implausibly old', () => {
    const year = new Date().getFullYear();
    expect(validateDirector(director({ dateOfBirth: `${year - 10}-01-01` }))?.message).toMatch(/at least 18/i);
    expect(validateDirector(director({ dateOfBirth: `${year - 130}-01-01` }))?.message).toMatch(/check this/i);
  });
});

describe('the whole draft', () => {
  it('accepts a complete application', () => {
    expect(validateDraft(company({ directors: [director()] }))).toBeNull();
  });

  it('requires at least one director', () => {
    expect(validateDraft(company({ directors: [] }))?.field).toBe('directors');
  });

  it('names which director is wrong', () => {
    const draft = company({
      directors: [director(), director({ email: 'bad', bankVerificationNumber: '33333333333' })],
    });
    const err = validateDraft(draft);
    expect(err?.message).toContain('Director 2');
    expect(err?.field).toBe('directors.1.email');
  });

  it('catches two directors sharing a BVN', () => {
    /*
     * A BVN identifies one human, and this can only be seen across entries — which
     * is why it lives here rather than in validateDirector. Almost always a
     * copy-paste while filling in the second director, and 9PSB reject the whole
     * bundle for it without saying which two collided.
     */
    const draft = company({
      directors: [director(), director({ firstName: 'Bola', email: 'bola@x.ng' })],
    });
    const err = validateDraft(draft);
    expect(err?.field).toBe('directors.1.bankVerificationNumber');
    expect(err?.message).toMatch(/already used/i);
  });

  it('checks the company before the directors', () => {
    // No point telling someone their director list is short while the business
    // name is still blank.
    const draft = company({ businessName: '', directors: [] });
    expect(validateDraft(draft)?.field).toBe('businessName');
  });
});

describe('phone numbers', () => {
  it('accepts the ways a Nigerian number is actually written', () => {
    for (const p of ['08031234567', '0803 123 4567', '+2348031234567', '2348031234567', '8031234567']) {
      expect(isValidNigerianPhone(p)).toBe(true);
    }
  });

  it('rejects the wrong length', () => {
    for (const p of ['0803123456', '080312345678', '', '   ', 'not a phone']) {
      expect(isValidNigerianPhone(p)).toBe(false);
    }
  });
});

describe('dates are parsed, not pattern-matched', () => {
  it('normalises both separators', () => {
    expect(normaliseDateInput('1985-04-12')).toBe('1985-04-12');
    expect(normaliseDateInput('1985/04/12')).toBe('1985-04-12');
  });

  it('rejects strings that only LOOK like dates', () => {
    // All of these satisfy /^\d{4}-\d{2}-\d{2}$/.
    expect(normaliseDateInput('9999-99-99')).toBeNull();
    expect(normaliseDateInput('1985-13-01')).toBeNull();
    expect(normaliseDateInput('2000-02-31')).toBeNull();
  });

  it('rejects junk', () => {
    for (const bad of ['', '  ', 'today', '12-04-1985']) {
      expect(normaliseDateInput(bad)).toBeNull();
    }
  });
});

describe('status copy', () => {
  it('only offers a resubmission after a rejection', () => {
    /*
     * An approved business has nothing to resubmit, and one under review would be
     * opening a second application while the first is still live — which the
     * server refuses with a 409 the customer cannot interpret.
     */
    expect(statusCopy('REJECTED').canResubmit).toBe(true);
    expect(statusCopy('APPROVED').canResubmit).toBe(false);
    expect(statusCopy('PENDING').canResubmit).toBe(false);
    expect(statusCopy('UNDER_REVIEW').canResubmit).toBe(false);
  });

  it('shows the reviewer note on a rejection, because that is the actionable part', () => {
    const copy = statusCopy('REJECTED', 'Your CAC certificate was unreadable.');
    expect(copy.body).toBe('Your CAC certificate was unreadable.');
    expect(copy.tone).toBe('error');
  });

  it('falls back to something actionable when a rejection carries no note', () => {
    const copy = statusCopy('REJECTED', null);
    expect(copy.body).toMatch(/contact support/i);
  });

  it('treats an unknown status as pending rather than throwing', () => {
    // The server owns this vocabulary; a new value must not blank the screen.
    expect(statusCopy('SOMETHING_NEW').tone).toBe('pending');
  });
});

describe('required documents', () => {
  it('names the two that block approval', () => {
    expect(missingRequiredDocuments([])).toEqual(['CAC certificate', 'TIN certificate']);
  });

  it('clears as they arrive, case-insensitively', () => {
    expect(missingRequiredDocuments([{ kind: 'cac_certificate' }])).toEqual(['TIN certificate']);
    expect(missingRequiredDocuments([{ kind: 'CAC_CERTIFICATE' }, { kind: 'TIN_CERTIFICATE' }])).toEqual([]);
  });

  it('does not treat optional documents as blocking', () => {
    // Refusing to proceed without a MEMART would stop a sole trader who has none
    // from applying at all.
    expect(missingRequiredDocuments([{ kind: 'MEMART' }])).toEqual(['CAC certificate', 'TIN certificate']);
  });
});

describe('option lists stay consistent with the server', () => {
  it('offers business types the schema documents', () => {
    expect(BUSINESS_TYPES.map((b) => b.value)).toEqual(['BN', 'LTD', 'PLC', 'NGO', 'OTHER']);
  });

  it('offers a non-empty industry list ending in Other', () => {
    expect(INDUSTRIAL_SECTORS.length).toBeGreaterThan(5);
    expect(INDUSTRIAL_SECTORS[INDUSTRIAL_SECTORS.length - 1]).toBe('Other');
  });

  it('only uses document kinds the server accepts', () => {
    // The server whitelist. A kind not on it is rejected with UNKNOWN_DOCUMENT_KIND.
    const serverKinds = [
      'CAC_CERTIFICATE',
      'TIN_CERTIFICATE',
      'MEMART',
      'UTILITY_BILL',
      'BOARD_RESOLUTION',
      'SCUML_CERTIFICATE',
      'OTHER',
    ];
    for (const doc of DOCUMENT_KINDS) {
      expect(serverKinds).toContain(doc.kind);
    }
  });
});

describe('director names', () => {
  it('joins the parts that exist without leaving gaps', () => {
    expect(directorName({ firstName: 'Ada', lastName: 'Okafor' })).toBe('Ada Okafor');
    expect(directorName({ firstName: 'Ada', otherNames: 'Ngozi', lastName: 'Okafor' })).toBe('Ada Ngozi Okafor');
    expect(directorName({ firstName: 'Ada' })).toBe('Ada');
    expect(directorName({})).toBe('');
  });
});
