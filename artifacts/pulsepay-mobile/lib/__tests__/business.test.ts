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
    const draft = company({
      directors: [director(), director({ firstName: 'Bola', email: 'bola@x.ng' })],
    });
    const err = validateDraft(draft);
    expect(err?.field).toBe('directors.1.bankVerificationNumber');
    expect(err?.message).toMatch(/already used/i);
  });

  it('checks the company before the directors', () => {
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
