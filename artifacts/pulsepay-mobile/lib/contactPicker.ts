import { Platform } from 'react-native';

export interface PickedContact {
  phone: string;
  name: string;
}

export type PickOutcome =
  | { status: 'picked'; contact: PickedContact }
  | { status: 'cancelled' }
  | { status: 'denied' }
  | { status: 'unavailable' };

export function normaliseNgPhone(raw: string): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return null;

  if (digits.length === 11 && digits.startsWith('0')) return digits;
  if (digits.startsWith('234')) {
    const rest = digits.slice(3);
    if (rest.length === 10) return `0${rest}`;
    if (rest.length === 11 && rest.startsWith('0')) return rest;
  }
  if (digits.length === 10 && !digits.startsWith('0')) return `0${digits}`;
  return null;
}

export async function pickContactPhone(): Promise<PickOutcome> {
  if (Platform.OS === 'web') return { status: 'unavailable' };

  try {
    const Contacts = await import('expo-contacts');

    const { status } = await Contacts.requestPermissionsAsync();
    if (status !== 'granted') return { status: 'denied' };

    const contact = await Contacts.presentContactPickerAsync();
    if (!contact) return { status: 'cancelled' };

    const numbers = contact.phoneNumbers ?? [];
    for (const entry of numbers) {
      const phone = normaliseNgPhone(entry?.number ?? '');
      if (phone) return { status: 'picked', contact: { phone, name: contact.name ?? '' } };
    }

    return { status: 'cancelled' };
  } catch {
    return { status: 'unavailable' };
  }
}
