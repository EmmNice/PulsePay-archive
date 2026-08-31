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
  changedFields,
  draftFromCurrent,
  pendingRequest,
  requestPayload,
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
