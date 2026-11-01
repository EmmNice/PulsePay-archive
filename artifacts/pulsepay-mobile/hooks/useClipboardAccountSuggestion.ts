/**
 * Offer the account number on the clipboard when the transfer screen comes into view.
 *
 * The clipboard is read on focus rather than at launch, so the iOS paste banner only appears where
 * entering an account number is the point of the screen. `hasStringAsync` runs first because it does
 * not trigger the banner. The number is only suggested, never filled in: a wrong prefill can send
 * money to the wrong person, and the name lookup confirms the owner before the transfer proceeds.
 */
import { useCallback, useRef, useState } from "react";
import { useFocusEffect } from "expo-router";
import * as Clipboard from "expo-clipboard";

import {
  accountNumberFromClipboard,
  markClipboardAccountSettled,
  settledClipboardAccounts,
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
   * False to skip the read entirely, for example once the flow has left the form step, so no banner
   * appears while the customer reviews or enters a PIN.
   */
  enabled?: boolean;
}): ClipboardAccountSuggestion {
  const { current, ownAccountNumber, enabled = true } = params;

  const [suggestion, setSuggestion] = useState<string | null>(null);

  /*
   * The settled list lives in the module, not a ref, because `HomeScreen` is keyed on
   * `useScreenInstance('/')` and remounts on every return, which would re-offer a dismissed number.
   */
  const offered = useRef<string | null>(null);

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
              dismissed: settledClipboardAccounts(),
              ownAccountNumber,
            })
          ) {
            return;
          }

          offered.current = candidate;
          setSuggestion(candidate);
        } catch {
          /* A failed clipboard read is silent; the customer types the number as usual. */
        }
      })();

      return () => {
        cancelled = true;
      };
      // `current` is left out of the dependencies so typing does not trigger a read and an iOS banner.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled, ownAccountNumber]),
  );

  /* Record, then clear. The write stays outside the state updater, which React may call twice. */
  const settle = useCallback(() => {
    if (offered.current) markClipboardAccountSettled(offered.current);
    offered.current = null;
    setSuggestion(null);
  }, []);

  return { suggestion, accept: settle, dismiss: settle };
}
