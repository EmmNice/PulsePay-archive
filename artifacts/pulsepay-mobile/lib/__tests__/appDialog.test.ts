/*
 * PulsePay's own dialogs replace the operating system's grey alert boxes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  __resetAppDialogsForTests,
  appAlert,
  type DialogRequest,
  showAppDialog,
  subscribeAppDialog,
} from '../appDialog';

const ROOT = join(import.meta.dirname, '..', '..');

function watch() {
  const seen: (DialogRequest | null)[] = [];
  subscribeAppDialog((r) => seen.push(r));
  return { current: () => seen[seen.length - 1] ?? null };
}

afterEach(() => __resetAppDialogsForTests());

describe('showAppDialog', () => {
  it('resolves with the chosen button', async () => {
    const host = watch();
    const answer = showAppDialog({ title: 'Sign out?', actions: [{ label: 'Sign out' }, { label: 'Cancel' }] });
    host.current()!.settle(0);
    expect(await answer).toBe(0);
    expect(host.current()).toBeNull();
  });

  it('queues a second dialog behind the first, like the system alert', async () => {
    const host = watch();
    const first = showAppDialog({ title: 'One', actions: [] });
    const second = showAppDialog({ title: 'Two', actions: [] });
    expect(host.current()!.title).toBe('One');
    host.current()!.settle(0);
    expect(await first).toBe(0);
    expect(host.current()!.title).toBe('Two');
    host.current()!.settle(null);
    expect(await second).toBeNull();
  });

  it('ignores a second answer — a button press then a dismissal is one answer', async () => {
    const host = watch();
    const answer = showAppDialog({ title: 'x', actions: [{ label: 'a' }, { label: 'b' }] });
    const request = host.current()!;
    request.settle(1);
    request.settle(null);
    expect(await answer).toBe(1);
  });
});

describe('appAlert keeps the Alert.alert contract', () => {
  it('runs the pressed button', async () => {
    const host = watch();
    const onPress = vi.fn();
    appAlert('Use face unlock next time?', 'msg', [{ text: 'Use face unlock', onPress }, { text: 'Not now', style: 'cancel' }]);
    host.current()!.settle(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('a dismissal runs onDismiss and the cancel handler', async () => {
    const host = watch();
    const onDismiss = vi.fn();
    const onCancel = vi.fn();
    appAlert('t', 'm', [{ text: 'Go' }, { text: 'Not now', style: 'cancel', onPress: onCancel }], { onDismiss });
    host.current()!.settle(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('draws cancel quiet and destructive as a warning, and is not dismissable without a cancel', () => {
    const host = watch();
    appAlert('Sign out?', 'm', [{ text: 'Sign out', style: 'destructive' }, { text: 'Cancel', style: 'cancel' }]);
    const request = host.current()!;
    expect(request.tone).toBe('warning');
    expect(request.actions).toEqual([
      { label: 'Sign out', destructive: true, quiet: false },
      { label: 'Cancel', destructive: false, quiet: true },
    ]);
    expect(request.dismissable).toBe(true);
    request.settle(1);
    appAlert('Pick one', 'm', [{ text: 'A' }, { text: 'B' }]);
    expect(host.current()!.dismissable).toBe(false);
  });
});

describe('no system alert is left in the app', () => {
  it('nothing outside tests calls Alert.alert', () => {
    const hits = execSync(
      "grep -rln 'Alert\\.alert(' app components hooks context lib --include=*.ts --include=*.tsx | grep -v __tests__ | grep -v 'lib/appDialog.ts' || true",
      { cwd: ROOT, encoding: 'utf8' },
    ).trim();
    expect(hits).toBe('');
  });

  it('the host is mounted once at the root', () => {
    expect(readFileSync(join(ROOT, 'app', '_layout.tsx'), 'utf8')).toContain('<AppDialogHost />');
  });

  it('the face unlock offer is PulsePay-branded and says the phone will confirm', () => {
    const login = readFileSync(join(ROOT, 'app', '(auth)', 'login.tsx'), 'utf8');
    expect(login).toContain("icon: hardware.kind === 'face' ? 'smile' : 'unlock'");
    expect(login).toContain("Your phone will ask you to confirm it's you.");
  });

  it('the OS biometric check itself is still the OS prompt — never imitated', () => {
    const appLock = readFileSync(join(ROOT, 'lib', 'appLock.ts'), 'utf8');
    expect(appLock).toContain('authenticateAsync(');
  });
});
