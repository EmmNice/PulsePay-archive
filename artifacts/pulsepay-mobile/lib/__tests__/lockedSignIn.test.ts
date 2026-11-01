import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { clearLockedSignIn, holdLockedSignIn, peekLockedSignIn, readLockedFaceReply, takeLockedSignIn } from '../lockedSignIn';

const read = (p: string) => readFileSync(join(__dirname, '..', '..', p), 'utf8');

describe('Emergency Lock unlocked at sign-in', () => {
  it('keeps the sign-in details in memory only, for one use', () => {
    holdLockedSignIn('ada@x.ng', 'pw');
    expect(peekLockedSignIn()).toEqual({ email: 'ada@x.ng' });
    expect(takeLockedSignIn()).toEqual({ email: 'ada@x.ng', password: 'pw' });
    expect(takeLockedSignIn()).toBeNull();
    holdLockedSignIn('a', 'b');
    clearLockedSignIn();
    expect(takeLockedSignIn()).toBeNull();
    expect(read('lib/lockedSignIn.ts')).not.toMatch(/secureStore|AsyncStorage|storage\./);
  });

  it('reads every answer of the confirm call', () => {
    expect(readLockedFaceReply(200, { unlocked: true }).kind).toBe('unlocked');
    expect(readLockedFaceReply(202, {}).kind).toBe('pending');
    expect(readLockedFaceReply(401, { code: 'FACE_CHECK_FAILED', attemptsLeft: 2 })).toMatchObject({ kind: 'failed', final: false, attemptsLeft: 2 });
    expect(readLockedFaceReply(401, { code: 'FACE_CHECK_FAILED_FINAL', attemptsLeft: 0 })).toMatchObject({ kind: 'failed', final: true });
    expect(readLockedFaceReply(401, { code: 'SIGN_IN_AGAIN' }).kind).toBe('sign_in_again');
    expect(readLockedFaceReply(503, { code: 'LIVENESS_CHECK_UNAVAILABLE' }).kind).toBe('unavailable');
  });

  it('the login screen sends a locked account to the face check, never into the app', () => {
    const login = read('app/(auth)/login.tsx');
    expect(login).toContain("result.type === 'lock_face_required'");
    expect(login).toContain("pathname: '/(auth)/unlock-face'");
    expect(login).toContain("result.type === 'lock_support_required'");
    const ctx = read('context/AuthContext.tsx');
    expect(ctx).toContain("body?.code === 'EMERGENCY_LOCK_FACE_REQUIRED'");
    expect(ctx).toContain("body?.code === 'EMERGENCY_LOCK_SUPPORT_REQUIRED'");
    const screen = read('app/(auth)/unlock-face.tsx');
    expect(screen).toContain("'/api/auth/locked/face/start'");
    expect(screen).toContain("'/api/auth/locked/face/confirm'");
    // Signs in only after the server said unlocked.
    expect(screen.indexOf("await login(creds.email, creds.password)")).toBeGreaterThan(screen.indexOf("out.kind === 'failed'"));
  });
});
