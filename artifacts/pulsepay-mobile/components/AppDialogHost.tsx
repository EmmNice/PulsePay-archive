import React, { useEffect, useState } from 'react';
import type { Feather } from '@expo/vector-icons';
import { AppDialog } from '@/components/AppDialog';
import { type DialogRequest, subscribeAppDialog } from '@/lib/appDialog';

/**
 * Draws the dialogs requested through `appAlert` / `showAppDialog` (lib/appDialog.ts).
 *
 * Mounted once at the root, inside the theme provider so the dialog follows light and dark mode.
 */
export function AppDialogHost() {
  const [current, setCurrent] = useState<DialogRequest | null>(null);

  useEffect(() => subscribeAppDialog(setCurrent), []);

  if (!current) return null;

  return (
    <AppDialog
      key={current.id}
      visible
      tone={current.tone}
      icon={current.icon as keyof typeof Feather.glyphMap | undefined}
      title={current.title}
      message={current.message}
      dismissable={current.dismissable}
      actions={current.actions.map((action, index) => ({
        ...action,
        onPress: () => current.settle(index),
      }))}
      /*
       * AppDialog calls onDismiss before a button's onPress. Deferring the "dismissed" answer by a
       * microtask lets the button's choice land first; `settle` ignores whichever comes second.
       */
      onDismiss={() => {
        void Promise.resolve().then(() => current.settle(null));
      }}
    />
  );
}
