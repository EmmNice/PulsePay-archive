/**
 * Whether the customer has chosen to hide their balance — the rules, as pure functions.
 *
 * ## Why this is persisted at all
 *
 * The eye toggle was `useState(false)`, so hiding the balance lasted until the component
 * unmounted. Backgrounding the app, navigating away and back, or a cold start all put the
 * figure back on screen. That is the opposite of what the control is for: somebody hides
 * their balance because of who might see the phone, and the phone being picked up again
 * later is exactly the moment the preference needs to still hold.
 *
 * ## Why the default is "visible" but the INITIAL render is masked
 *
 * A first-time customer should see their balance — an app that hides it by default is
 * broken, not private. So an absent preference means visible.
 *
 * But "absent" and "not read yet" are different states, and storage is asynchronous. If
 * the unread state rendered as visible, then every launch by a customer who HAD hidden
 * their balance would flash the real figure for a frame before masking it. A privacy
 * control that leaks the thing it protects on every single launch does not work.
 *
 * So the unresolved state renders masked, and the balance appears once the preference is
 * known to permit it. The cost is a brief `₦ *****` for customers who never hid anything;
 * the alternative cost is showing the balance to whoever the customer was hiding it from.
 * `shouldMask` encodes that asymmetry so no call site has to re-derive it.
 *
 * Pure — no react-native imports — so this is unit-testable. See lib/apiBase.ts for why
 * that constraint exists in this project.
 */

/**
 * The AsyncStorage key.
 *
 * `@`-prefixed, unlike the `pulsepay_`-prefixed keys in lib/secureStorage.ts, because it
 * was specified that way and a storage key is a compatibility surface: renaming it later
 * silently resets the preference for everyone who had set it. Registered in
 * `PREFERENCE_KEYS` alongside the others so the full set is discoverable in one place.
 */
export const HIDE_BALANCE_KEY = '@pulsepay_hide_balance';

/** What the app knows about the preference. `null` = not read yet. */
export type HideBalancePreference = boolean | null;

/**
 * Read the stored value.
 *
 * Anything other than a literal `"true"` is false. Deliberately strict rather than
 * truthy-coerced: a value like `"false"` is what this module itself writes, and a
 * half-written or foreign value should fall back to the documented default (visible)
 * rather than to whichever branch a loose check happened to take.
 */
export function parseHideBalance(raw: string | null | undefined): boolean {
  return raw === 'true';
}

/** Serialise for storage. Explicit `"false"` rather than removing the key. */
export function serialiseHideBalance(hidden: boolean): string {
  /*
   * `"false"` is written rather than deleting the key, so that "I chose to show it" and
   * "I have never chosen" are distinguishable in storage. Nothing depends on that today —
   * both render visible — but a future default-to-hidden policy for, say, a shared-device
   * mode would need to tell them apart, and by then the data would be gone.
   */
  return hidden ? 'true' : 'false';
}

/**
 * Should the amount be masked right now?
 *
 * True while the preference is unknown. See the docblock: masking an unresolved state is
 * what stops a hidden balance flashing on screen during every cold start.
 */
export function shouldMask(preference: HideBalancePreference): boolean {
  return preference !== false;
}

/** The mask itself, so the string cannot drift between the label and the figure. */
export const MASKED_BALANCE = '₦ *****';
