/**
 * Choosing a phone number from the device's contacts.
 *
 * ## Why this is worth a native permission
 *
 * Eleven digits typed by hand is the slowest and most dangerous step of a top-up: a
 * single wrong digit sends the airtime to a stranger's line and it cannot be recovered.
 * Recents cover the numbers a customer has already paid; the contact book covers the
 * first time, which is exactly when there is no recent to fall back on.
 *
 * ## The permission is asked for at the moment it is used, never at launch
 *
 * A wallet that asks for the address book on first open looks like a data grab, and it
 * is the request people refuse. Asked when the customer taps the contact icon, the
 * reason is self-evident.
 *
 * ## Why only the number comes back
 *
 * Nothing is stored, uploaded or indexed. `pickContactPhone` returns one normalised
 * MSISDN and a display name for the confirmation line, and the contact list never
 * leaves this function. There is deliberately no "sync my contacts" anywhere in this
 * module — that is a different feature with a different consent conversation.
 *
 * ## Why the failures are silent
 *
 * A denied permission and a cancelled picker are both ordinary outcomes, not errors: the
 * customer can still type the number, which is what they were doing before. Only a
 * genuine inability to open the picker is worth a word, and even then the field stays
 * usable.
 */
import { Platform } from 'react-native';

export interface PickedContact {
  /** Digits only, normalised to a Nigerian local format where possible. */
  phone: string;
  /** For the confirmation line under the field. May be empty. */
  name: string;
}

export type PickOutcome =
  | { status: 'picked'; contact: PickedContact }
  /** Cancelled, or the chosen contact had no usable number. */
  | { status: 'cancelled' }
  /** Permission refused. The customer types instead; nothing is broken. */
  | { status: 'denied' }
  /** No contacts module (web), or the picker could not be opened. */
  | { status: 'unavailable' };

/**
 * Normalise whatever the address book holds into the 11-digit local form the bill
 * routes expect.
 *
 * Contacts are stored however the owner typed them: `0803 123 4567`,
 * `+234 803 123 4567`, `234-803-123-4567`. Sending any of those through unchanged is a
 * failed purchase at best and a top-up to a mis-parsed number at worst, so the
 * conversion happens here rather than being left to each screen.
 */
export function normaliseNgPhone(raw: string): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return null;

  // 0803… — already local.
  if (digits.length === 11 && digits.startsWith('0')) return digits;
  // 234803… — country code, with or without the trunk zero.
  if (digits.startsWith('234')) {
    const rest = digits.slice(3);
    if (rest.length === 10) return `0${rest}`;
    if (rest.length === 11 && rest.startsWith('0')) return rest;
  }
  // 803… — the trunk zero was dropped.
  if (digits.length === 10 && !digits.startsWith('0')) return `0${digits}`;
  /*
   * Anything else is refused rather than guessed at. A short code, a landline or a
   * foreign number would otherwise be padded into something that looks valid and is
   * not — and the whole point of this module is to avoid paying the wrong line.
   */
  return null;
}

/**
 * Open the OS contact picker and return one number.
 *
 * `expo-contacts` is imported lazily so the native module is only touched when the
 * customer actually asks for it — a top-level import would load it (and on some
 * platforms initialise it) during every launch, on every screen that imports this file.
 */
export async function pickContactPhone(): Promise<PickOutcome> {
  if (Platform.OS === 'web') return { status: 'unavailable' };

  try {
    const Contacts = await import('expo-contacts');

    const { status } = await Contacts.requestPermissionsAsync();
    if (status !== 'granted') return { status: 'denied' };

    /*
     * The SYSTEM picker, not our own list.
     *
     * `presentContactPickerAsync` shows the OS UI and hands back only the contact the
     * customer chose. The alternative — `getContactsAsync` into a screen of our own —
     * would mean reading the entire address book into the app's memory to display it,
     * which is a far larger claim on the customer's data for the same single number.
     */
    const contact = await Contacts.presentContactPickerAsync();
    if (!contact) return { status: 'cancelled' };

    const numbers = contact.phoneNumbers ?? [];
    for (const entry of numbers) {
      const phone = normaliseNgPhone(entry?.number ?? '');
      if (phone) return { status: 'picked', contact: { phone, name: contact.name ?? '' } };
    }

    /*
     * Chosen, but nothing usable on it — a contact with only an email, or only a
     * landline. Reported as cancelled: the customer made a choice that cannot be
     * fulfilled, and an error would imply they did something wrong.
     */
    return { status: 'cancelled' };
  } catch {
    return { status: 'unavailable' };
  }
}
