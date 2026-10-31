/*
 * Client half of the staff console step-up (server: api-server/src/staff/stepUp.ts).
 *
 * A sensitive console request comes back 428 STEP_UP_REQUIRED. `apiRequest` hands the challenge to
 * whatever handler is registered here (the StepUpDialog mounted in AdminApp), waits for the staff
 * member to confirm their Staff ID and passkey or emailed code, and retries the same request once
 * with the one-time grant in X-Staff-Step-Up. In the customer app nothing registers a handler, so a
 * 428 there is surfaced as an ordinary error.
 */

export const STEP_UP_HEADER = "X-Staff-Step-Up";

export interface StepUpChallenge {
  action: string;
  actionLabel: string;
  target: string;
  message?: string;
}

type Handler = (challenge: StepUpChallenge) => Promise<string | null>;

let handler: Handler | null = null;
let queue: Promise<unknown> = Promise.resolve();

export function setStepUpHandler(h: Handler): () => void {
  handler = h;
  return () => {
    if (handler === h) handler = null;
  };
}

export function hasStepUpHandler(): boolean {
  return handler !== null;
}

/** One dialog at a time: a second sensitive request waits for the first confirmation to finish. */
export function requestStepUp(challenge: StepUpChallenge): Promise<string | null> {
  const h = handler;
  if (!h) return Promise.resolve(null);
  const next = queue.then(() => h(challenge), () => h(challenge));
  queue = next.catch(() => null);
  return next;
}

export async function readStepUpChallenge(res: Response): Promise<StepUpChallenge | null> {
  if (res.status !== 428) return null;
  try {
    const body = await res.clone().json();
    if (body?.code !== "STEP_UP_REQUIRED" || typeof body.target !== "string") return null;
    return {
      action: String(body.action ?? ""),
      actionLabel: String(body.actionLabel ?? "Confirm this action"),
      target: body.target,
      message: typeof body.message === "string" ? body.message : undefined,
    };
  } catch {
    return null;
  }
}
