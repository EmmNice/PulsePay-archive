import { useId } from 'react';
import { usePreventScreenCapture } from 'expo-screen-capture';

/**
 * Block screenshots and screen recording while a sensitive view is on screen: PIN entry, full card
 * details, receipts. Android sets FLAG_SECURE (screenshots and recordings come out black, and the
 * app's preview in Recents is blank); iOS hides the content from screen recording and mirroring.
 *
 * Each mounted view holds its own key, so closing one sheet does not unprotect a screen that is
 * still showing a PIN pad underneath. Sharing a receipt still works: it is rendered in the app
 * (react-native-view-shot), not captured from the screen.
 *
 * Needs expo-screen-capture in the native binary (build 25 onwards).
 */
export function useSecureScreen(label: string): void {
  const id = useId();
  usePreventScreenCapture(`pulsepay:${label}:${id}`);
}
