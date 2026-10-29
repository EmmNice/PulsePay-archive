/**
 * The app passcode: six digits the customer chooses to open the app, like Kuda's. It is NOT the
 * transaction PIN (which approves payments) and never leaves this phone. Only a salted, stretched
 * hash is kept, in the device keychain. Five wrong tries and the passcode stops working until the
 * customer signs in with their password.
 */
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { secureStore } from './secureStorage';

export const APP_PASSCODE_LENGTH = 6;
export const MAX_PASSCODE_FAILURES = 5;
const KEY = 'pulsepay_app_passcode';
const ITERATIONS = 20_000;

export interface StoredPasscode {
  userId: string;
  salt: string;
  hash: string;
  failures: number;
}

export function hashPasscode(code: string, salt: string): string {
  return bytesToHex(pbkdf2(sha256, utf8ToBytes(code), utf8ToBytes(salt), { c: ITERATIONS, dkLen: 32 }));
}

/** Six digits, not all the same and not a straight run (111111, 123456, 654321). */
export function passcodeProblem(code: string): string | null {
  if (!/^\d{6}$/.test(code)) return 'Your passcode must be 6 digits.';
  if (/^(\d)\1{5}$/.test(code)) return 'Avoid six of the same digit.';
  if ('0123456789'.includes(code) || '9876543210'.includes(code)) return 'Avoid a straight run of digits.';
  return null;
}

async function read(): Promise<StoredPasscode | null> {
  try {
    const raw = await secureStore.get(KEY);
    return raw ? (JSON.parse(raw) as StoredPasscode) : null;
  } catch {
    return null;
  }
}

/** True when this customer has a working passcode on this phone. */
export async function hasAppPasscode(userId: string | null | undefined): Promise<boolean> {
  const p = await read();
  return !!p && !!userId && p.userId === userId && p.failures < MAX_PASSCODE_FAILURES;
}

export async function setAppPasscode(userId: string, code: string): Promise<void> {
  const salt = `${userId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
  const value: StoredPasscode = { userId, salt, hash: hashPasscode(code, salt), failures: 0 };
  await secureStore.set(KEY, JSON.stringify(value));
}

export async function removeAppPasscode(): Promise<void> {
  await secureStore.remove(KEY).catch(() => {});
}

export type PasscodeCheck = { ok: true } | { ok: false; attemptsLeft: number; disabled: boolean };

export async function checkAppPasscode(userId: string, code: string): Promise<PasscodeCheck> {
  const p = await read();
  if (!p || p.userId !== userId || p.failures >= MAX_PASSCODE_FAILURES) {
    return { ok: false, attemptsLeft: 0, disabled: true };
  }
  if (hashPasscode(code, p.salt) === p.hash) {
    if (p.failures) await secureStore.set(KEY, JSON.stringify({ ...p, failures: 0 }));
    return { ok: true };
  }
  const failures = p.failures + 1;
  await secureStore.set(KEY, JSON.stringify({ ...p, failures }));
  return { ok: false, attemptsLeft: Math.max(0, MAX_PASSCODE_FAILURES - failures), disabled: failures >= MAX_PASSCODE_FAILURES };
}

/** After a password unlock the passcode works again. */
export async function resetPasscodeFailures(): Promise<void> {
  const p = await read();
  if (p && p.failures) await secureStore.set(KEY, JSON.stringify({ ...p, failures: 0 }));
}
