/**
 * The app side of PulsePay's one identity-verification service (api-server identity/verification.ts).
 *
 * The customer never starts a face check. When the server decides an action is risky (a phone-number
 * change, a password or PIN reset, the first payment after an unusual sign-in or on a new phone, a
 * payment the fraud engine flags) it answers 428 IDENTITY_VERIFICATION_REQUIRED with a challenge id.
 * `apiRequest` (lib/api.ts) hands that to `runIdentityVerification`, which:
 *
 *   1. explains why in one short dialog ("Quick face check before we change your phone number");
 *   2. opens bytID's hosted camera check (a live selfie compared with the BVN/NIN photo);
 *   3. asks the server for the result (the app never decides it);
 *   4. on a pass, returns the challenge id, and `apiRequest` re-sends the ORIGINAL request once with
 *      `X-Identity-Challenge`. The same idempotency key goes with it, so a payment can't happen twice.
 *
 * A failed check offers another try while tries are left; after the last one the action stays blocked
 * and the customer is pointed to support. Requests that hit 428 at the same moment share one check.
 */
import { showAppDialog } from '@/lib/appDialog';
import { pollDelays } from '@/lib/identityLogic';

export const IDENTITY_CHALLENGE_HEADER = 'X-Identity-Challenge';
export const IDENTITY_REQUIRED_CODE = 'IDENTITY_VERIFICATION_REQUIRED';

export interface VerificationRequired {
  code?: string;
  challengeId?: string;
  reason?: string;
  status?: string;
  message?: string;
}

interface JsonReply {
  status: number;
  body: Record<string, unknown>;
}

export interface VerificationDeps {
  post: (path: string) => Promise<JsonReply>;
  openBrowser: (url: string) => Promise<void>;
  ask: typeof showAppDialog;
  sleep: (ms: number) => Promise<void>;
  delays: () => number[];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export function isVerificationRequired(status: number, body: Record<string, unknown>): boolean {
  return status === 428 && body.code === IDENTITY_REQUIRED_CODE && typeof body.challengeId === 'string';
}

async function runOnce(req: VerificationRequired, deps: VerificationDeps): Promise<string | null> {
  const id = req.challengeId!;
  // Already passed for this exact action and not yet spent: no second face check.
  if (req.status === 'PASSED') return id;
  const intro = await deps.ask({
    title: 'Quick face check',
    message:
      `${req.message ?? 'We need a quick face check to keep your account safe.'} ` +
      "We'll compare a live selfie with your BVN/NIN photo.",
    icon: 'user-check',
    actions: [{ label: 'Start face check' }, { label: 'Not now', quiet: true }],
  });
  if (intro !== 0) return null;

  const base = `/api/identity/verification/${encodeURIComponent(id)}`;
  for (;;) {
    const started = await deps.post(`${base}/start`);
    if (started.status !== 201 || !str(started.body.url)) {
      await deps.ask({
        title: "Face check isn't available",
        message: str(started.body.message) ?? 'Please try again in a moment.',
        tone: 'error',
        actions: [{ label: 'OK' }],
      });
      return null;
    }
    await deps.openBrowser(str(started.body.url)!);

    let res = await deps.post(`${base}/confirm`);
    for (const delay of deps.delays()) {
      if (res.status !== 202) break;
      await deps.sleep(delay);
      res = await deps.post(`${base}/confirm`);
    }

    if (res.status === 200 && res.body.outcome === 'PASSED') return id;

    if (res.status === 202) {
      // The customer closed the camera page early, or bytID is still deciding.
      const again = await deps.ask({
        title: 'Face check not finished',
        message: "We didn't get a result. You can try again now.",
        tone: 'warning',
        actions: [{ label: 'Try again' }, { label: 'Not now', quiet: true }],
      });
      if (again !== 0) return null;
      continue;
    }

    const message = str(res.body.message) ?? "We couldn't confirm it was you.";
    if (res.body.code === 'FACE_CHECK_FAILED') {
      const again = await deps.ask({
        title: "That didn't match",
        message,
        tone: 'warning',
        actions: [{ label: 'Try again' }, { label: 'Not now', quiet: true }],
      });
      if (again !== 0) return null;
      continue;
    }
    // FACE_CHECK_FAILED_FINAL, TOO_MANY_FAILED_CHECKS, an expired check, etc.
    await deps.ask({ title: "We couldn't confirm it's you", message, tone: 'error', actions: [{ label: 'OK' }] });
    return null;
  }
}

const inFlight = new Map<string, Promise<string | null>>();

/** Resolves to the passed challenge id, or null when the customer stopped or the check failed. */
export function runIdentityVerification(req: VerificationRequired, deps: VerificationDeps): Promise<string | null> {
  const id = req.challengeId;
  if (!id) return Promise.resolve(null);
  const running = inFlight.get(id);
  if (running) return running;
  const p = runOnce(req, deps)
    .catch(() => null)
    .finally(() => inFlight.delete(id));
  inFlight.set(id, p);
  return p;
}

export function defaultVerificationDeps(post: VerificationDeps['post']): VerificationDeps {
  return {
    post,
    openBrowser: async (url) => {
      const WebBrowser = await import('expo-web-browser');
      await WebBrowser.openBrowserAsync(url);
    },
    ask: showAppDialog,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    delays: pollDelays,
  };
}
