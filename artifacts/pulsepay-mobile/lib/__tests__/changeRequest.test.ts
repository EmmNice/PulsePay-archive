/**
 * Mobile parity for the personal-detail change request.
 *
 * There is no shared package between the two clients, so `lib/changeRequestLogic.ts` is a mirror
 * of the web module. A mirror that nothing checks is just two files that used to agree — and
 * this session already found the cost of exactly that on the Fin trend cell, where the server
 * had been sending a field the web type discarded.
 *
 * So these do two jobs: exercise the logic, and assert it still matches both the web copy and
 * the server, which is the only authority.
 */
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

/** Comments stripped, so nothing passes against the prose describing the fix. */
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

  /*
   * The only exports allowed to exist on one platform and not the other, and why.
   *
   * Kept as an explicit list rather than relaxing the comparison to a subset check, because
   * the point of this test is to catch a rule quietly going missing from one copy. Anything
   * not named here must exist on both. Each entry is asserted below to be absent from the
   * other platform, so a name cannot be parked here and then added to both — the allowlist
   * cannot rot into a blanket exemption.
   */
  const PLATFORM_ONLY: Record<string, 'web' | 'mobile'> = {
    // A file-input `accept` string. There is no file input in React Native.
    DOCUMENT_ACCEPT_ATTRIBUTE: 'web',
  };

  it('keeps the same rule set as the web copy', () => {
    /*
     * Compared by exported surface rather than byte-for-byte: the two files have different
     * docblocks by design. What must not diverge is which decisions exist.
     */
    const web = read('artifacts/pulsepay-web/src/features/profile/changeRequestLogic.ts');
    const mobile = read('artifacts/pulsepay-mobile/lib/changeRequestLogic.ts');

    /** Every `export const`/`export function`/`export type` name in a module. */
    const exportsOf = (source: string): string[] =>
      [...source.matchAll(/^export (?:const|function|type|interface) (\w+)/gm)]
        .map((m) => m[1]!)
        .sort();

    const shared = (source: string): string[] =>
      exportsOf(source).filter((name) => !PLATFORM_ONLY[name]);

    // Set equality both ways. A one-directional `toContain` loop would pass while the mobile
    // copy quietly lost a rule, which is the drift this test exists to catch.
    expect(shared(mobile)).toEqual(shared(web));
    expect(shared(mobile).length).toBeGreaterThan(8);

    // Every exemption must be real: present on the platform that claims it, absent on the
    // other. Without this, the allowlist would be a place to hide drift.
    for (const [name, platform] of Object.entries(PLATFORM_ONLY)) {
      const owner = platform === 'web' ? web : mobile;
      const other = platform === 'web' ? mobile : web;
      expect(exportsOf(owner), `${name} should be exported by ${platform}`).toContain(name);
      expect(exportsOf(other), `${name} should NOT be exported by the other client`).not.toContain(
        name,
      );
    }
  });

  it('shares the document rules with the web copy, value for value', () => {
    /*
     * The export NAMES matching is not enough for these: a 12 MB ceiling on mobile and 5 MB
     * on web would satisfy the check above while sending customers into a server refusal.
     * The values themselves have to agree, and with the server.
     */
    const web = read('artifacts/pulsepay-web/src/features/profile/changeRequestLogic.ts');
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

/**
 * The correction flow, which is now its own screen.
 *
 * It used to be a collapsed card at the bottom of Personal details. These assertions did not change
 * when it moved — only the file they read — because the guarantees are about the FORM, not about
 * which screen happens to host it. The Personal-details assertions that were mixed in here are in
 * their own block below, against their own file, for exactly that reason.
 */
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
    // Only one may be in flight, so offering the form alongside it invites a 409.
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
    // Mobile reads it from GET /api/virtual-account via useAccountNumber — the read the web
    // page was still getting wrong. It stays.
    expect(screen).toContain('useAccountNumber');
    expect(screen).toContain('accountNumber ?? ');
  });

  it('keeps Personal details read-only, with no route into the correction flow', () => {
    /*
     * This assertion is the reverse of what it used to be, and the reversal was a decision.
     *
     * A "Something wrong here?" row used to sit at the bottom of this screen, defended on the
     * grounds that somebody opening Personal details BECAUSE their name is wrong should be able
     * to report it from the screen showing the problem.
     *
     * That lost. Personal details is where a customer READS their details; a second route into a
     * three-day review process made the screen read as a place to edit them, and the request now
     * has one home under Services with the other requests. The invariant that actually matters —
     * that the form is still reachable — is asserted in the next test, not by this screen.
     */
    expect(screen).not.toContain('link-request-correction');
    expect(screen).not.toContain('/name-change');
  });

  it('leaves exactly one entry point to the form, under Services', () => {
    /*
     * The pair to the test above. Removing the profile row is only safe while Services still
     * offers the route — otherwise the screen exists and nothing reaches it.
     */
    const services = read('artifacts/pulsepay-mobile/lib/homeActions.ts');
    expect(services).toContain("route: '/name-change'");
    expect(services).toContain('Name and date of birth');
  });

  it('no longer carries the form itself, so there is one place a correction is requested', () => {
    /*
     * Two copies of a flow that uploads an identity document and writes a review request is the
     * failure this move exists to prevent — they drift, and the one nobody is looking at is the one
     * that keeps a stale validation rule.
     */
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
    // Mirrors scheduledNameOf on the server: an effective time with no name is corrupt, and
    // "your account will show  at 4:32" is worse than showing nothing at all.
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
    // The sweep runs every two minutes, so "due" and "applied" are not the same instant.
    // "in -1 minutes" is the kind of detail that makes an app feel unfinished.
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
    /*
     * Without this the delay reintroduces the original bug. The caller refreshes once per
     * approval id; a mismatch that persists for an hour would fire the one-shot immediately,
     * refetch, still see the old name, and never retry — leaving "Approved" above the old
     * name for the whole hour with nothing left to correct it.
     */
    const scheduled = scheduledNameChangeOf({
      pendingFirstName: 'Adaeze',
      pendingMiddleName: null,
      pendingLastName: 'Okafor',
      pendingNameEffectiveAt: '2026-09-01T15:00:00.000Z',
    });
    expect(approvedChangeNotYetVisible(approved as any, showing, scheduled)).toBeNull();
  });

  it('still reports a genuine mismatch once nothing is scheduled', () => {
    // The original bug must remain detected: approved, applied server-side, screen stale.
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
    // The reported complaint: finishing a name update and still seeing the notice about it.
    // `lastDecided` was simply the newest decided row in a 20-row history, so it never left.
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
    // A decline whose reason is dropped because of a missing timestamp is a customer who
    // never learns why. Lingering is the better failure.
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



/* ────────────────────────────────────────────────────────────────────────────
 * The supporting document
 * ──────────────────────────────────────────────────────────────────────────── */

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
    // Android camera captures come through as IMG_0001.JPG.
    expect(validateDocument({ name: 'IMG_0001.JPG', size: 1000 }, 'NIN_SLIP')).toBeNull();
  });

  it.each(['affidavit.docx', 'proof.heic', 'clip.mp4'])('refuses %s', (name) => {
    const problem = validateDocument({ name, size: 1000 }, 'NIN_SLIP');
    expect(problem).not.toBeNull();
    expect(problem!.message).toMatch(/PNG, JPG or PDF/);
  });

  it('refuses a file over 5 MB before the upload starts', () => {
    // Absolute bytes, not `DOCUMENT_MAX_BYTES + 1`: expressing it in terms of the constant
    // would make this test move with the constant and hide drift from the server's 5 MB.
    const problem = validateDocument({ name: 'photo.jpg', size: 6 * 1024 * 1024 }, 'NIN_SLIP');
    expect(problem).not.toBeNull();
    expect(problem!.message).toMatch(/5 MB/);
  });

  it('allows a file of exactly the limit', () => {
    expect(validateDocument({ name: 'photo.jpg', size: 5 * 1024 * 1024 }, 'NIN_SLIP')).toBeNull();
  });

  it('lets a file of unknown size through to the server', () => {
    /*
     * ImagePicker does not always report `fileSize`. Refusing a file we cannot measure would
     * block a legitimate upload on the basis of a missing field; the server still enforces
     * the ceiling, so the worst case is a refusal we could not have predicted.
     */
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
    /*
     * The `{ uri, name, type }` part cannot be checked at runtime here. Node's FormData
     * accepts only a Blob or a string, so a plain object is coerced to '[object Object]' —
     * whereas React Native's own implementation keeps it and streams the file off disk.
     * Asserting the coerced value would be asserting the test environment's behaviour, not
     * the app's, so the shape is pinned at source instead, next to the cast that expresses it.
     */
    const form = requestFormData(draft, CURRENT_FOR_FORM, file, 'NIN_SLIP');
    expect(form.has('document')).toBe(true);

    const logic = read('artifacts/pulsepay-mobile/lib/changeRequestLogic.ts');
    expect(logic).toContain("form.append(\"document\", document as unknown as Blob)");
    // The same cast the existing, working Tier-3 address upload uses.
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

  it('reads identically to the web copy', () => {
    // Same sentence on both clients. A customer who checks on their phone and then on the
    // web should not see two different accounts of the same request.
    const web = read('artifacts/pulsepay-web/src/features/profile/changeRequestLogic.ts');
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
    /*
     * The subtext is derived rather than literal: it names the documents either way, but says
     * "upload" only on a build that can accept a file and "take or choose a photo" otherwise.
     * The wording itself is asserted in proofPicker.test.ts, against both module lists.
     */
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
    // Rendered from the shared constant rather than a hand-written list, so a type added
    // to the contract appears here without another edit.
    expect(screen).toContain('DOCUMENT_TYPE_OPTIONS.map');
  });

  it('blocks submission while the document is missing or wrong', () => {
    expect(screen).toContain('validateDocument(requestDoc, requestDocType)');
    expect(screen).toContain('disabled={!!firstProblem || submitRequest.isPending}');
  });

  it('posts multipart, since the JSON helper cannot carry a file', () => {
    /*
     * The server hard-requires the document now, so `api.post` on this route would fail
     * every time with SUPPORTING_DOCUMENT_REQUIRED. This is the assertion that would have
     * caught that.
     */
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
    // The field names are the contract with multer and are asserted against the server
    // above. Building the form inline here would put them in two places.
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
    /*
     * Stricter than the proof for a reason. A retained proof would be the wrong evidence; a retained
     * letter would be the previous request's INSTRUCTION, authorising a spelling the customer is no
     * longer asking for.
     */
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
    // The refusal must come before the file is stored, or an oversized file would be
    // attached and only rejected on submit.
    expect(picker.indexOf('validateDocument(picked')).toBeLessThan(picker.indexOf('setRequestDoc(picked)'));
  });

  it('validates the letter with the letter rule, not the proof rule', () => {
    /*
     * One picker serves both attachments, so the branch that chooses the validator is what stops a
     * letter being checked against `requestDocType` — which would demand a document TYPE the letter
     * does not have and refuse every letter.
     */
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
    /*
     * The button is disabled by `firstProblem`, but the mutation guards too: a disabled button is a
     * render-time promise and this is the code that actually builds the request.
     */
    const submitBody = screen.slice(
      screen.indexOf('const submitRequest = useMutation'),
      screen.indexOf('const withdrawRequest = useMutation'),
    );
    expect(submitBody).toContain('if (!requestLetter)');
    expect(screen).toContain('validateAuthorisationLetter(requestLetter)');
  });

  it('never hardcodes the accepted formats', () => {
    /*
     * Picking a PDF needs `expo-document-picker`, a NATIVE module — so it cannot exist on an
     * installed binary until a new build, and code importing it cannot run over the air. The
     * formats line is therefore derived from MODULES_IN_BINARY rather than written here, so
     * the build that adds the module turns the promise on by itself.
     *
     * A hardcoded string is the failure this guards: either it says PDF on a build that
     * cannot produce one (a dead end for the customer), or it keeps saying photos-only after
     * the capability lands (a feature nobody discovers).
     */
    expect(screen).toContain('proofFormatsNote()');
    expect(raw).not.toContain('PNG or JPG (Max 5MB)');
    expect(raw).not.toContain('PNG, JPG, PDF (Max 5MB)');
  });

  it('renders its sources from the binary contract, not a fixed list', () => {
    expect(screen).toContain('availableProofSources().map');
    // No hand-written camera/library buttons left to drift from the contract.
    expect(screen).not.toContain('button-attach-proof-camera"');
  });

  it('shows the submitted date and the review state on the locked card', () => {
    expect(screen).toContain('pendingReviewNotice(pending)');
  });

  it('does not offer the editable fields while a request is in flight', () => {
    // The pending card and the form are the two arms of one ternary, so there is no path
    // that renders both.
    const guard = screen.indexOf('{pending ? (');
    const firstInput = screen.indexOf('label="First name"');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(firstInput);
    expect(screen.slice(guard, firstInput)).toContain(') : (');
  });
});
