/*
 * PulsePay's own dialogs, callable like `Alert.alert`.
 *
 * `Alert.alert` draws the operating system's dialog — on Android the grey Material box with
 * upper-case teal buttons that customers saw for "Use face unlock next time?" and "Sign out".
 * It cannot be styled, so it looked like a different app at exactly the moments that should
 * feel most trustworthy: security choices. This keeps the same call shape, so screens switch
 * over without restructuring, and renders through the branded `AppDialog`
 * (components/AppDialogHost.tsx, mounted once at the root).
 *
 * The operating system's own biometric sheet is NOT replaced by this, and must not be: only the
 * OS can read a face or fingerprint, and a look-alike drawn by the app would be a phishing
 * surface. The PulsePay dialog explains and asks; the OS sheet then does the check.
 *
 * No React Native import, so the queueing is unit-testable.
 */

export type AppDialogTone = 'info' | 'success' | 'warning' | 'error';

export interface AppAlertButton {
  text?: string;
  onPress?: () => void | Promise<void>;
  style?: 'default' | 'cancel' | 'destructive';
}

export interface AppAlertOptions {
  /** Defaults to true for one button or when a `cancel` button exists. */
  cancelable?: boolean;
  onDismiss?: () => void;
  tone?: AppDialogTone;
  /** A Feather icon name to show instead of the tone's. */
  icon?: string;
}

export interface DialogRequest {
  id: number;
  title: string;
  message?: string;
  tone: AppDialogTone;
  icon?: string;
  dismissable: boolean;
  actions: { label: string; destructive?: boolean; quiet?: boolean }[];
  /** Index of the chosen action, or null when dismissed without one. */
  settle: (choice: number | null) => void;
}

type Listener = (current: DialogRequest | null) => void;

let nextId = 1;
const queue: DialogRequest[] = [];
const listeners = new Set<Listener>();

function publish(): void {
  const current = queue[0] ?? null;
  for (const listener of listeners) listener(current);
}

export function subscribeAppDialog(listener: Listener): () => void {
  listeners.add(listener);
  listener(queue[0] ?? null);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether a host is mounted to draw dialogs. */
export function hasAppDialogHost(): boolean {
  return listeners.size > 0;
}

/**
 * Show a dialog and wait for the answer. Dialogs queue: a second one waits for the first,
 * which is how the OS alert behaves and what the existing call sites assume.
 */
export function showAppDialog(input: {
  title: string;
  message?: string;
  tone?: AppDialogTone;
  icon?: string;
  dismissable?: boolean;
  actions: { label: string; destructive?: boolean; quiet?: boolean }[];
}): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const request: DialogRequest = {
      id: nextId++,
      title: input.title,
      message: input.message,
      tone: input.tone ?? 'info',
      icon: input.icon,
      dismissable: input.dismissable ?? true,
      actions: input.actions.length ? input.actions : [{ label: 'OK' }],
      settle: (choice) => {
        if (settled) return;
        settled = true;
        const at = queue.indexOf(request);
        if (at >= 0) queue.splice(at, 1);
        publish();
        resolve(choice);
      },
    };
    queue.push(request);
    publish();
  });
}

/**
 * A drop-in for `Alert.alert(title, message, buttons, options)`.
 *
 * Button order is kept as written. A `cancel` button is drawn quiet, a `destructive` one in
 * the warning colour. Dismissing with the back button or the backdrop runs `options.onDismiss`
 * — and, like the OS alert, the cancel button's handler when there is one.
 */
export function appAlert(
  title: string,
  message?: string,
  buttons?: AppAlertButton[],
  options: AppAlertOptions = {},
): void {
  const list: AppAlertButton[] = buttons?.length ? buttons : [{ text: 'OK' }];
  const cancelIndex = list.findIndex((b) => b.style === 'cancel');
  const dismissable = options.cancelable ?? (list.length === 1 || cancelIndex >= 0);

  void showAppDialog({
    title,
    message,
    tone: options.tone ?? inferTone(list),
    icon: options.icon,
    dismissable,
    actions: list.map((b) => ({
      label: b.text ?? 'OK',
      destructive: b.style === 'destructive',
      quiet: b.style === 'cancel',
    })),
  }).then((choice) => {
    if (choice === null) {
      options.onDismiss?.();
      if (cancelIndex >= 0) void list[cancelIndex]!.onPress?.();
      return;
    }
    void list[choice]?.onPress?.();
  });
}

function inferTone(buttons: AppAlertButton[]): AppDialogTone {
  return buttons.some((b) => b.style === 'destructive') ? 'warning' : 'info';
}

/** Test seam: drop every pending dialog. */
export function __resetAppDialogsForTests(): void {
  queue.length = 0;
  listeners.clear();
}
