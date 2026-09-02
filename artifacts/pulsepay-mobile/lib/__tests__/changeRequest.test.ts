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
  requestPayload,
  scheduledNameChangeOf,
  scheduledNameIsDue,
  scheduledNameText,
  statusPresentation,
  validateDraft,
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

    // Set equality both ways. A one-directional `toContain` loop would pass while the mobile
    // copy quietly lost a rule, which is the drift this test exists to catch.
    expect(exportsOf(mobile)).toEqual(exportsOf(web));
    expect(exportsOf(mobile).length).toBeGreaterThan(8);
  });

  it('does not decide the BVN rule on the client', () => {
    const logic = codeOnly(read('artifacts/pulsepay-mobile/lib/changeRequestLogic.ts'));
    expect(logic).not.toContain('dateOfBirthSource');
  });
});

describe('the mobile screen', () => {
  const screen = codeOnly(read('artifacts/pulsepay-mobile/app/profile.tsx'));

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
