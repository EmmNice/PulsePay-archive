/**
 * Local-storage keys that must survive a sign-out, in one place.
 *
 * These were duplicated as inline string arrays in `use-auth.ts` and
 * `use-admin-lock.ts`. That was survivable while there was one application; with the
 * customer app and the admin console built separately it is not, because each
 * application now has its own theme key and a list that omits it silently wipes that
 * application's stored preference on every sign-out.
 *
 * Nothing here identifies or authenticates anyone. A key belongs in this list only if
 * losing it would be an annoyance rather than a security improvement — a device
 * identifier the backend uses for recognition, and a display preference. Session
 * tokens and credentials are deliberately absent: they must be cleared.
 */

/** The customer app's theme preference. */
export const CUSTOMER_THEME_KEY = "pulsepay-ui-theme";

/** The admin console's theme preference. Separate so the two cannot overwrite each other. */
export const ADMIN_THEME_KEY = "pulsepay-admin-theme";

/**
 * Keys preserved across a sign-out.
 *
 * Both theme keys are listed regardless of which application is running. The two are
 * built separately and served from different origins, so only one is ever actually
 * present — and naming both means neither application can clear the other's
 * preference if that ever stops being true.
 */
export const PERSISTENT_STORAGE_KEYS: readonly string[] = [
  /*
   * The device identifier deliberately survives. Clearing it presents the next
   * sign-in as coming from an unrecognised device, which triggers a step-up on every
   * login and trains people to approve step-ups without reading them.
   */
  "pulsepay_device_id",
  "pulsepay_device_verified",
  CUSTOMER_THEME_KEY,
  ADMIN_THEME_KEY,
];
