/**
 * Offer the account number on the clipboard, when the customer is somewhere it makes sense.
 *
 * ## Why the read happens on FOCUS and not at launch
 *
 * Reading a clipboard is reading whatever the customer last copied, wherever they copied it. Doing
 * that when the app starts means doing it with no idea why — and on iOS it shows the customer a
 * "pasted from" banner for something they never asked for, which reads as the app going through
 * their phone.
 *
 * Reading when the TRANSFER screen comes into view is a different act. The customer has navigated to
 * the one screen whose entire purpose is entering an account number, so a read there is obviously in
 * service of what they are doing, and the banner iOS shows makes sense to them.
 *
 * ## Why it suggests rather than fills
 *
 * A wrong prefill on a transfer screen is how money reaches the wrong person. So this never writes to
 * the field: it returns a candidate, the screen shows it as something to tap, and `accountNumber`
 * only changes because the customer chose it. The name lookup then confirms the owner before the
 * transfer can proceed, which is the real safety net.
 *
 * `hasStringAsync` runs first because it does not trigger the iOS paste banner. On a clipboard
 * holding an image, or nothing, the customer sees no banner at all.
 */
import { useCallback, useRef, useState } from "react";
import { useFocusEffect } from "expo-router";
import * as Clipboard from "expo-clipboard";

import {
  accountNumberFromClipboard,
  shouldOfferClipboardAccount,
} from "@/lib/clipboardAccount";

export interface ClipboardAccountSuggestion {
  /** The number to offer, or null when there is nothing worth offering. */
  suggestion: string | null;
  /** Called when the customer takes it. Clears the offer and remembers not to re-offer. */
  accept: () => void;
  /** Called when the customer dismisses it. Remembers, so it does not come back. */
  dismiss: () => void;
}

export function useClipboardAccountSuggestion(params: {
  /** What is currently typed in the account field. */
  current: string;
  /** The customer's own account number, so it is never offered back to them. */
  ownAccountNumber?: string | null;
  /**
   * False to stop reading entirely — e.g. once the flow has left the form step.
   *
   * The read is skipped rather than the result discarded, so no banner appears on a screen where the
   * customer is reviewing or entering a PIN.
   */
  enabled?: boolean;
}): ClipboardAccountSuggestion {
  const { current, ownAccountNumber, enabled = true } = params;

  const [suggestion, setSuggestion] = useState<string | null>(null);
  /** Candidates the customer has already accepted or dismissed, for this screen instance. */
  const settled = useRef<string[]>([]);

  useFocusEffect(
    useCallback(() => {
      if (!enabled) return;

      let cancelled = false;

      void (async () => {
        try {
          // Does not trigger the iOS paste banner. Nothing on the clipboard, or an image, stops here.
          const hasText = await Clipboard.hasStringAsync();
          if (cancelled || !hasText) return;

          const raw = await Clipboard.getStringAsync();
          if (cancelled) return;

          const candidate = accountNumberFromClipboard(raw);
          if (
            !shouldOfferClipboardAccount({
              candidate,
              current,
              dismissed: settled.current,
              ownAccountNumber,
            })
          ) {
            return;
          }

          setSuggestion(candidate);
        } catch {
          /*
           * A clipboard read can fail — a permission the customer revoked, a platform that refuses,
           * an unreadable item. There is nothing to tell them: this is a convenience they did not ask
           * for, so it fails to nothing and they type the number as before.
           */
        }
      })();

      return () => {
        cancelled = true;
      };
      // `current` is deliberately out of the dependency list. Re-reading on every keystroke would
      // fire a clipboard read — and an iOS banner — while the customer is typing. The read belongs to
      // arriving on the screen; `shouldOfferClipboardAccount` uses the value captured at that moment.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled, ownAccountNumber]),
  );

  const settle = useCallback(() => {
    setSuggestion((offered) => {
      if (offered) settled.current = [...settled.current, offered];
      return null;
    });
  }, []);

  return { suggestion, accept: settle, dismiss: settle };
}
