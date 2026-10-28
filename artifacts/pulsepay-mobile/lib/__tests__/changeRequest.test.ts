import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import {
  approvedChangeNotYetVisible,
  changedFields,
  draftFromCurrent,
  nameChangeCountdown,
  outcomeStillRelevant,
  pendingRequest,
  pendingReviewNotice,
  requestFormData,
  requestPayload,
  scheduledNameChangeOf,
  scheduledNameIsDue,
  scheduledNameText,
  statusPresentation,
  validateDocument,
  validateDraft,
  DOCUMENT_ACCEPTED_EXTENSIONS,
  DOCUMENT_MAX_BYTES,
  DOCUMENT_TYPE_OPTIONS,
  NAME_PATTERN,
  REQUESTABLE_FIELDS,
  type ChangeRequestSummary,
} from '../changeRequestLogic';

const REPO = path.resolve(__dirname, '..', '..', '..', '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
}

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const CURRENT = {
  firstName: 'Adaeze',
  middleName: 'Ngozi',
  lastName: 'Adeyemo',
  dateOfBirth: '1995-04-12',
};
const REASON = 'My surname is spelled wrongly, it should be Adeyemi.';

describe('the mobile draft behaves like the web one', () => {
  it('starts as what the account holds', () => {
    expect(draftFromCurrent(CURRENT).lastName).toBe('Adeyemo');
    expect(draftFromCurrent(CURRENT).reason).toBe('');
  });

  it('sends only what changed', () => {
    const draft = { ...draftFromCurrent(CURRENT), lastName: 'Adeyemi', reason: REASON };
    expect(requestPayload(draft, CURRENT).changes).toEqual({ lastName: 'Adeyemi' });
  });

  it('accepts a complete draft and refuses an incomplete one', () => {
    const draft = { ...draftFromCurrent(CURRENT), lastName: 'Adeyemi', reason: REASON };
    expect(validateDraft(draft, CURRENT)).toBeNull();
    expect(validateDraft({ ...draft, reason: 'fix' }, CURRENT)?.field).toBe('reason');
    expect(validateDraft(draftFromCurrent(CURRENT), CURRENT)).not.toBeNull();
  });

  it('accepts Nigerian names', () => {
    const base = { ...draftFromCurrent(CURRENT), reason: REASON };
    for (const name of ['Ọláwálé', "N'guessan", 'Ade-Bello']) {
      expect(validateDraft({ ...base, firstName: name }, CURRENT), name).toBeNull();
    }
  });

  it('lets a middle name be cleared', () => {
    const draft = { ...draftFromCurrent(CURRENT), middleName: '', reason: REASON };
    expect(changedFields(draft, CURRENT).map((c) => c.field)).toEqual(['middleName']);
    expect(validateDraft(draft, CURRENT)).toBeNull();
  });

  it('never reports an unknown status as approved', () => {
    expect(statusPresentation('SOMETHING_NEW').tone).toBe('neutral');
  });

  it('finds the request in flight', () => {
    const requests = [{ id: 9, status: 'PENDING' }] as ChangeRequestSummary[];
    expect(pendingRequest(requests)?.id).toBe(9);
  });
});

describe('the mirror has not drifted', () => {
  it('uses the same name pattern as the server', () => {
    const server = read('artifacts/api-server/src/profileChangeRequests.ts');
    const match = /const NAME_PATTERN = (\/.*\/u);/.exec(server);
    expect(match, 'NAME_PATTERN not found in the server module').not.toBeNull();
    expect(match![1]).toBe(NAME_PATTERN.toString());
  });

  it('offers the same fields as the server allows', () => {
    const server = read('artifacts/api-server/src/profileChangeRequests.ts');
    const block = server.slice(
      server.indexOf('export const REQUESTABLE_FIELDS'),
      server.indexOf('] as const;', server.indexOf('export const REQUESTABLE_FIELDS')),
    );
    for (const field of REQUESTABLE_FIELDS) {
      expect(block, `${field} must be requestable server-side`).toContain(`"${field}"`);
    }
  });

  const PLATFORM_ONLY: Record<string, 'web' | 'mobile'> = {
    DOCUMENT_ACCEPT_ATTRIBUTE: 'web',
  };

  it('has one rule set, and both apps take it from the shared package', () => {
    /*
     * The two copies had drifted: web did not know PROCESSING, the status the server sets while an
     * administrator applies a request, so it treated an in-flight request as finished. The rules now
     * live once, in @workspace/change-requests. Each app keeps only its own upload code.
     */
    const web = read('artifacts/pulsepay-web/src/features/profile/changeRequestLogic.ts');
    const mobile = read('artifacts/pulsepay-mobile/lib/changeRequestLogic.ts');
    for (const [name, src] of [['web', web], ['mobile', mobile]] as const) {
      expect(src, name).toContain('export * from "@workspace/change-requests";');
      // No rule may be re-declared alongside the re-export.
      expect(src, name).not.toMatch(/export function (pendingRequest|statusPresentation|validateDocument)\b/);
      expect(src, name).not.toMatch(/export const (DOCUMENT_MAX_BYTES|REQUESTABLE_FIELDS)\b/);
    }
    for (const [name, platform] of Object.entries(PLATFORM_ONLY)) {
      const owner = platform === 'web' ? web : mobile;
      const other = platform === 'web' ? mobile : web;
      expect(owner, `${name} should be exported by ${platform}`).toContain(`export const ${name}`);
      expect(other, `${name} should NOT be exported by the other client`).not.toContain(`export const ${name}`);
    }
  });

  it('shares the document rules with the web copy, value for value', () => {
    const web = read('lib/change-requests/src/index.ts');
    expect(web).toContain('export const DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;');
    expect(DOCUMENT_MAX_BYTES).toBe(5 * 1024 * 1024);

    expect(web).toContain(
      'export const DOCUMENT_ACCEPTED_EXTENSIONS = [".png", ".jpg", ".jpeg", ".pdf"] as const;',
    );
    expect([...DOCUMENT_ACCEPTED_EXTENSIONS]).toEqual(['.png', '.jpg', '.jpeg', '.pdf']);

    const server = read('artifacts/api-server/src/profileChangeRequests.ts');
    const literal = server.slice(
      server.indexOf('export const DOCUMENT_TYPES = ['),
      server.indexOf('] as const;', server.indexOf('export const DOCUMENT_TYPES = [')),
    );
    const serverTypes = [...literal.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]!).sort();
    expect(serverTypes.length).toBeGreaterThan(0);
    expect(DOCUMENT_TYPE_OPTIONS.map((o) => o.value).sort()).toEqual(serverTypes);
    for (const option of DOCUMENT_TYPE_OPTIONS) {
      expect(server).toContain(`${option.value}: "${option.label}"`);
    }
  });

  it('does not decide the BVN rule on the client', () => {
    const logic = codeOnly(read('artifacts/pulsepay-mobile/lib/changeRequestLogic.ts'));
    expect(logic).not.toContain('dateOfBirthSource');
  });
});

describe('the name-change screen', () => {
  const screen = codeOnly(read('artifacts/pulsepay-mobile/app/name-change.tsx'));

  it('offers the request flow to everybody, not only when allowNameEdit is set', () => {
    const cardAt = screen.indexOf('button-open-change-request');
    const gateAt = screen.indexOf('{allowNameEdit && (');
    expect(cardAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(-1);
    expect(cardAt).toBeLessThan(gateAt);
  });

  it('shows a pending request instead of the form', () => {
    expect(screen).toContain('change-request-pending');
    expect(screen).toContain('pending ? (');
  });

  it('lets the customer withdraw, so a typo in their own request is not a dead end', () => {
    expect(screen).toContain('button-withdraw-change-request');
  });

});

describe('the personal details screen', () => {
  const screen = codeOnly(read('artifacts/pulsepay-mobile/app/profile.tsx'));

  it('shows the details the customer gave us', () => {
    expect(screen).toContain('label="Gender"');
    expect(screen).toContain('label="Address"');
    expect(screen).toContain('label="Identity"');
  });

  it('shows the document on file, never the number', () => {
    expect(screen).toContain('bvnOnFile');
    expect(screen).toContain('ninOnFile');
    expect(screen).not.toContain('bvnEncrypted');
  });

  it('keeps the account-number row it already fixed', () => {
    expect(screen).toContain('useAccountNumber');
    expect(screen).toContain('accountNumber ?? ');
  });

  it('keeps Personal details read-only, with no route into the correction flow', () => {
    expect(screen).not.toContain('link-request-correction');
    expect(screen).not.toContain('/name-change');
  });

  it('leaves exactly one entry point to the form, on the More screen', () => {
    const more = read('artifacts/pulsepay-mobile/app/account.tsx');
    expect(more).toContain("route: '/name-change'");
    expect(more).toContain('Name and Date of Birth');
    const services = read('artifacts/pulsepay-mobile/lib/homeActions.ts');
    expect(services).not.toContain("route: '/name-change'");
  });

  it('no longer carries the form itself, so there is one place a correction is requested', () => {
    expect(screen).not.toContain('button-open-change-request');
    expect(screen).not.toContain('requestFormData');
    expect(screen).not.toContain('/api/profile/change-requests');
  });
});

describe('a name change that is authorised but not live yet', () => {
  const armed = {
    pendingFirstName: 'Adaeze',
    pendingMiddleName: null,
    pendingLastName: 'Okafor',
    pendingNameEffectiveAt: '2026-09-01T15:00:00.000Z',
  };

  it('is read off the user the server already sends', () => {
    const scheduled = scheduledNameChangeOf(armed)!;
    expect(scheduled.firstName).toBe('Adaeze');
    expect(scheduled.lastName).toBe('Okafor');
    expect(scheduled.effectiveAt.toISOString()).toBe('2026-09-01T15:00:00.000Z');
  });

  it('is absent when nothing is scheduled', () => {
    expect(scheduledNameChangeOf({})).toBeNull();
    expect(scheduledNameChangeOf(null)).toBeNull();
    expect(scheduledNameChangeOf(undefined)).toBeNull();
  });

  it('refuses a schedule with no name, rather than rendering a blank one', () => {
    expect(scheduledNameChangeOf({ ...armed, pendingFirstName: null })).toBeNull();
    expect(scheduledNameChangeOf({ ...armed, pendingLastName: null })).toBeNull();
    expect(scheduledNameChangeOf({ ...armed, pendingNameEffectiveAt: 'nonsense' })).toBeNull();
  });

  it('joins the name without a double space when there is no middle name', () => {
    expect(scheduledNameText(scheduledNameChangeOf(armed)!)).toBe('Adaeze Okafor');
    expect(
      scheduledNameText(scheduledNameChangeOf({ ...armed, pendingMiddleName: 'Ngozi' })!),
    ).toBe('Adaeze Ngozi Okafor');
  });

  it('reports due only once the time has passed', () => {
    const s = scheduledNameChangeOf(armed);
    expect(scheduledNameIsDue(s, new Date('2026-09-01T14:59:59.000Z'))).toBe(false);
    expect(scheduledNameIsDue(s, new Date('2026-09-01T15:00:00.000Z'))).toBe(true);
    expect(scheduledNameIsDue(null)).toBe(false);
  });

  it('never counts down past zero', () => {
    const at = new Date('2026-09-01T15:00:00.000Z');
    expect(nameChangeCountdown(at, new Date('2026-09-01T15:01:00.000Z'))).toBe('any moment now');
    expect(nameChangeCountdown(at, new Date('2026-09-01T14:15:00.000Z'))).toBe('in about 45 minutes');
    expect(nameChangeCountdown(at, new Date('2026-09-01T14:00:00.000Z'))).toBe('in about an hour');
  });
});

describe('an approved change that is merely waiting is not stale', () => {
  const approved = [
    {
      id: 7,
      status: 'APPROVED',
      reason: 'Deed poll',
      reviewNote: null,
      reviewedAt: '2026-09-01T14:00:00.000Z',
      createdAt: '2026-09-01T13:00:00.000Z',
      changes: [{ field: 'firstName', label: 'First name', from: 'Ada', to: 'Adaeze' }],
    },
  ];
  const showing = { firstName: 'Ada', middleName: null, lastName: 'Okafor', dateOfBirth: null };

  it('REGRESSION: reports nothing to refresh while the hour has not elapsed', () => {
    const scheduled = scheduledNameChangeOf({
      pendingFirstName: 'Adaeze',
      pendingMiddleName: null,
      pendingLastName: 'Okafor',
      pendingNameEffectiveAt: '2026-09-01T15:00:00.000Z',
    });
    expect(approvedChangeNotYetVisible(approved as any, showing, scheduled)).toBeNull();
  });

  it('still reports a genuine mismatch once nothing is scheduled', () => {
    expect(approvedChangeNotYetVisible(approved as any, showing, null)?.id).toBe(7);
    expect(approvedChangeNotYetVisible(approved as any, showing)?.id).toBe(7);
  });

  it('reports nothing once the screen agrees with the approval', () => {
    expect(
      approvedChangeNotYetVisible(approved as any, { ...showing, firstName: 'Adaeze' }, null),
    ).toBeNull();
  });
});

describe('an outcome does not stay on screen for ever', () => {
  const decidedAt = '2026-09-01T12:00:00.000Z';
  const approved = { id: 1, status: 'APPROVED', reason: 'x', reviewNote: null, reviewedAt: decidedAt, createdAt: decidedAt, changes: [] };
  const declined = { ...approved, id: 2, status: 'REJECTED' };

  it('REGRESSION: an approval stops being shown after a day', () => {
    expect(outcomeStillRelevant(approved as any, new Date('2026-09-01T18:00:00.000Z'))).toBe(true);
    expect(outcomeStillRelevant(approved as any, new Date('2026-09-03T12:00:00.000Z'))).toBe(false);
  });

  it('a decline keeps for a month, because it carries the only copy of the reason', () => {
    expect(outcomeStillRelevant(declined as any, new Date('2026-09-20T12:00:00.000Z'))).toBe(true);
    expect(outcomeStillRelevant(declined as any, new Date('2026-10-20T12:00:00.000Z'))).toBe(false);
  });

  it('is not an outcome at all for PENDING or WITHDRAWN', () => {
    expect(outcomeStillRelevant({ ...approved, status: 'PENDING' } as any)).toBe(false);
    expect(outcomeStillRelevant({ ...approved, status: 'WITHDRAWN' } as any)).toBe(false);
    expect(outcomeStillRelevant(undefined)).toBe(false);
  });

  it('shows a decision with no usable timestamp rather than swallowing it', () => {
    expect(outcomeStillRelevant({ ...declined, reviewedAt: null } as any)).toBe(true);
    expect(outcomeStillRelevant({ ...declined, reviewedAt: 'nonsense' } as any)).toBe(true);
  });
});

describe('the approved copy does not claim more than it knows', () => {
  it('says approved, not applied — it is not visible for an hour', () => {
    const detail = statusPresentation('APPROVED').detail;
    expect(detail).not.toMatch(/has been applied/i);
    expect(detail).toMatch(/approved/i);
  });
});

describe('the attached document', () => {
  const A_VALID_FILE = { name: 'nin-slip.jpg', size: 900_000 };

  it('is required — no file is a blocking problem', () => {
    const problem = validateDocument(null, 'NIN_SLIP');
    expect(problem).not.toBeNull();
    expect(problem!.message).toMatch(/NIN|voter|passport|affidavit/i);
  });

  it('accepts a well-formed attachment', () => {
    expect(validateDocument(A_VALID_FILE, 'NIN_SLIP')).toBeNull();
  });

  it('ignores the case of the extension, as the server does', () => {
    expect(validateDocument({ name: 'IMG_0001.JPG', size: 1000 }, 'NIN_SLIP')).toBeNull();
  });

  it.each(['affidavit.docx', 'proof.heic', 'clip.mp4'])('refuses %s', (name) => {
    const problem = validateDocument({ name, size: 1000 }, 'NIN_SLIP');
    expect(problem).not.toBeNull();
    expect(problem!.message).toMatch(/PNG, JPG or PDF/);
  });

  it('refuses a file over 5 MB before the upload starts', () => {
    const problem = validateDocument({ name: 'photo.jpg', size: 6 * 1024 * 1024 }, 'NIN_SLIP');
    expect(problem).not.toBeNull();
    expect(problem!.message).toMatch(/5 MB/);
  });

  it('allows a file of exactly the limit', () => {
    expect(validateDocument({ name: 'photo.jpg', size: 5 * 1024 * 1024 }, 'NIN_SLIP')).toBeNull();
  });

  it('lets a file of unknown size through to the server', () => {
    expect(validateDocument({ name: 'photo.jpg' }, 'NIN_SLIP')).toBeNull();
    expect(validateDocument({ name: 'photo.jpg', size: undefined }, 'NIN_SLIP')).toBeNull();
  });

  it('refuses a document type the server does not know', () => {
    expect(validateDocument(A_VALID_FILE, 'SELFIE_WITH_ID')).not.toBeNull();
  });
});

describe('the multipart body', () => {
  const CURRENT_FOR_FORM = {
    firstName: 'Adaeze',
    middleName: 'Ngozi',
    lastName: 'Adeyemo',
    dateOfBirth: '1995-04-12',
  };
  const draft = {
    ...draftFromCurrent(CURRENT_FOR_FORM),
    lastName: 'Adeyemi',
    reason: '  My surname   is spelled wrongly.  ',
  };
  const file = { uri: 'file:///tmp/nin.jpg', name: 'nin.jpg', type: 'image/jpeg' };

  it('sends only the fields that actually changed', () => {
    const form = requestFormData(draft, CURRENT_FOR_FORM, file, 'NIN_SLIP');
    expect(JSON.parse(String(form.get('changes')))).toEqual({ lastName: 'Adeyemi' });
  });

  it('normalises the reason the same way the server will', () => {
    const form = requestFormData(draft, CURRENT_FOR_FORM, file, 'NIN_SLIP');
    expect(form.get('reason')).toBe('My surname is spelled wrongly.');
  });

  it('carries the document type', () => {
    const form = requestFormData(draft, CURRENT_FOR_FORM, file, 'COURT_AFFIDAVIT');
    expect(form.get('documentType')).toBe('COURT_AFFIDAVIT');
  });

  it('names the file field `document`, matching kycUpload.single on the server', () => {
    const form = requestFormData(draft, CURRENT_FOR_FORM, file, 'NIN_SLIP');
    expect(form.get('document')).not.toBeNull();
    const routes = read('artifacts/api-server/src/routes/routes.ts');
    expect(routes).toContain('kycUpload.single("document")');
  });

  it('sends the React Native part shape, asserted at source', () => {
    const form = requestFormData(draft, CURRENT_FOR_FORM, file, 'NIN_SLIP');
    expect(form.has('document')).toBe(true);

    const logic = read('artifacts/pulsepay-mobile/lib/changeRequestLogic.ts');
    expect(logic).toContain("form.append(\"document\", document as unknown as Blob)");
    expect(read('artifacts/pulsepay-mobile/lib/api.ts')).toContain('file as unknown as Blob');
  });
});

describe('a request being processed', () => {
  const processing: ChangeRequestSummary = {
    id: 7,
    status: 'PROCESSING',
    reason: 'Surname misspelled',
    reviewNote: null,
    reviewedAt: null,
    createdAt: '2026-03-03T09:00:00.000Z',
    changes: [{ field: 'lastName', label: 'Last name', from: 'Adeyemo', to: 'Adeyemi' }],
  };

  it('still counts as in flight, so the form stays locked', () => {
    expect(pendingRequest([processing])?.id).toBe(7);
  });

  it('is never presented as approved, because nothing has been written yet', () => {
    const presentation = statusPresentation('PROCESSING');
    expect(presentation.label).not.toMatch(/approved/i);
    expect(presentation.tone).toBe('pending');
    expect(presentation.detail).toMatch(/nothing has changed/i);
  });
});

describe('the notice on a request in flight', () => {
  const base = { status: 'PENDING', createdAt: '2026-03-03T09:00:00.000Z' };

  it('says when it was submitted and that compliance has it', () => {
    const notice = pendingReviewNotice(base);
    expect(notice).toContain('Your request was submitted on');
    expect(notice).toContain('under review by our compliance team');
    expect(notice).toContain('2026');
  });

  it('stops claiming it is awaiting review once it has been approved', () => {
    const notice = pendingReviewNotice({ ...base, status: 'PROCESSING' });
    expect(notice).not.toMatch(/under review/i);
    expect(notice).toMatch(/approved/i);
  });

  it("drops the date rather than printing 'Invalid Date'", () => {
    for (const createdAt of ['', 'not-a-date']) {
      const notice = pendingReviewNotice({ status: 'PENDING', createdAt });
      expect(notice).not.toMatch(/invalid date/i);
      expect(notice).toContain('under review by our compliance team');
    }
  });

  it('reads identically on web, because both use the shared package', () => {
    const web = read('lib/change-requests/src/index.ts');
    expect(web).toContain('and is currently under review by our compliance team.');
    expect(web).toContain('and has been approved. We are applying it to your account now.');
  });

  it('never names a partner, vendor or third party', () => {
    for (const status of ['PENDING', 'PROCESSING']) {
      const notice = pendingReviewNotice({ ...base, status });
      expect(notice).not.toMatch(/partner|vendor|third[- ]party|provider/i);
    }
  });
});

describe('the correction form on the mobile screen', () => {
  const raw = read('artifacts/pulsepay-mobile/app/name-change.tsx');
  const screen = codeOnly(raw);

  it('titles the upload exactly as the compliance copy requires', () => {
    expect(raw).toContain('Proof of Name Correction / Legal ID');
    expect(screen).toContain('proofSourcesNote()');
  });

  it('warns, under the last name, that the spelling must match BVN/NIN', () => {
    expect(raw).toContain('Ensure spelling matches your BVN/NIN records exactly to avoid rejection.');
    expect(screen.indexOf('label="Last name"')).toBeLessThan(screen.indexOf('bvn-match-note'));
  });

  it('calls the button Submit Correction Request, as web does', () => {
    expect(raw).toContain('Submit Correction Request');
    const web = read('artifacts/pulsepay-web/src/features/profile/ChangeRequestCard.tsx');
    expect(web).toContain('Submit Correction Request');
  });

  it('offers every document type the shared list defines', () => {
    expect(screen).toContain('DOCUMENT_TYPE_OPTIONS.map');
  });

  it('blocks submission while the document is missing or wrong', () => {
    expect(screen).toContain('validateDocument(requestDoc, requestDocType)');
    expect(screen).toContain('disabled={!!firstProblem || submitRequest.isPending}');
  });

  it('posts multipart, since the JSON helper cannot carry a file', () => {
    const submitBody = screen.slice(
      screen.indexOf('const submitRequest = useMutation'),
      screen.indexOf('const withdrawRequest = useMutation'),
    );
    expect(submitBody.length).toBeGreaterThan(0);
    expect(submitBody).toContain('api.uploadForm(');
    expect(submitBody).toContain('requestFormData(');
    expect(submitBody).not.toContain("api.post('/api/profile/change-requests'");
  });

  it('builds the body from the shared helper, not its own field names', () => {
    expect(screen).not.toContain("form.append('changes'");
    expect(screen).not.toContain('new FormData()');
  });

  it('clears the attachment after submitting and after withdrawing', () => {
    const submitBody = screen.slice(
      screen.indexOf('const submitRequest = useMutation'),
      screen.indexOf('const withdrawRequest = useMutation'),
    );
    const withdrawBody = screen.slice(
      screen.indexOf('const withdrawRequest = useMutation'),
      screen.indexOf('const [showAvatar'),
    );
    expect(submitBody).toContain('setRequestDoc(null)');
    expect(withdrawBody.length).toBeGreaterThan(0);
    expect(withdrawBody).toContain('setRequestDoc(null)');
  });

  it('clears the LETTER too, so the next request cannot reuse an old instruction', () => {
    const submitBody = screen.slice(
      screen.indexOf('const submitRequest = useMutation'),
      screen.indexOf('const withdrawRequest = useMutation'),
    );
    expect(submitBody).toContain('setRequestLetter(null)');
  });

  it('validates a picked file before accepting it into state', () => {
    const picker = screen.slice(
      screen.indexOf('const attachDocument = async'),
      screen.indexOf('const pickPhoto = async'),
    );
    expect(picker.length).toBeGreaterThan(0);
    expect(picker).toContain('validateDocument(picked, requestDocType)');
    expect(picker.indexOf('validateDocument(picked')).toBeLessThan(picker.indexOf('setRequestDoc(picked)'));
  });

  it('validates the letter with the letter rule, not the proof rule', () => {
    const picker = screen.slice(
      screen.indexOf('const attachDocument = async'),
      screen.indexOf('const pickPhoto = async'),
    );
    expect(picker).toContain('validateAuthorisationLetter(picked)');
    expect(picker).toContain('setRequestLetter(picked)');
    expect(picker.indexOf('validateAuthorisationLetter(picked)')).toBeLessThan(
      picker.indexOf('setRequestLetter(picked)'),
    );
  });

  it('asks for camera and library permission before opening either', () => {
    const picker = screen.slice(
      screen.indexOf('const attachDocument = async'),
      screen.indexOf('const pickPhoto = async'),
    );
    expect(picker).toContain('requestCameraPermissionsAsync');
    expect(picker).toContain('requestMediaLibraryPermissionsAsync');
    expect(picker.indexOf('permission.granted')).toBeLessThan(picker.indexOf('launchCameraAsync'));
  });

  it('refuses to submit without the letter, on the client as well as the server', () => {
    const submitBody = screen.slice(
      screen.indexOf('const submitRequest = useMutation'),
      screen.indexOf('const withdrawRequest = useMutation'),
    );
    expect(submitBody).toContain('if (!requestLetter)');
    expect(screen).toContain('validateAuthorisationLetter(requestLetter)');
  });

  it('never hardcodes the accepted formats', () => {
    expect(screen).toContain('proofFormatsNote()');
    expect(raw).not.toContain('PNG or JPG (Max 5MB)');
    expect(raw).not.toContain('PNG, JPG, PDF (Max 5MB)');
  });

  it('renders its sources from the binary contract, not a fixed list', () => {
    expect(screen).toContain('availableProofSources().map');
    expect(screen).not.toContain('button-attach-proof-camera"');
  });

  it('shows the submitted date and the review state on the locked card', () => {
    expect(screen).toContain('pendingReviewNotice(pending)');
  });

  it('does not offer the editable fields while a request is in flight', () => {
    const guard = screen.indexOf('{pending ? (');
    const firstInput = screen.indexOf('label="First name"');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(firstInput);
    expect(screen.slice(guard, firstInput)).toContain(') : (');
  });
});
