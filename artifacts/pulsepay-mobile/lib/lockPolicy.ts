/*
 * When the app locks is a security rule, shared with web through @workspace/app-lock. Only the
 * default is mobile's own choice.
 */
export {
  IDLE_CHECK_INTERVAL_MS,
  LOCK_MODES,
  LOCK_MODE_LABELS,
  TRANSIENT_ABSENCE_GRACE_MS,
  TRANSIENT_INACTIVE_GRACE_MS,
  effectiveBackgroundDelayFor,
  idleLockDeadline,
  idleLockDelayFor,
  isLockMode,
  lockDelayFor,
  shouldLockAfterBackground,
  shouldLockAfterIdle,
  type LockMode,
} from '@workspace/app-lock';

import type { LockMode } from '@workspace/app-lock';

/** Five minutes away from a phone in your pocket. */
export const DEFAULT_LOCK_MODE: LockMode = '5min';
