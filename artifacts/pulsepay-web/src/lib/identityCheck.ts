/*
 * Customer half of PulsePay's identity-verification service (server: api-server/src/identity/).
 *
 * The server asks for a face check before a risky action (phone-number change, password or PIN
 * reset, the first payment after an unusual sign-in, a payment the fraud engine flags) by answering
 * 428 IDENTITY_VERIFICATION_REQUIRED with a challenge id. `apiRequest` hands it to the handler
 * registered here (IdentityCheckDialog, mounted in CustomerApp), waits for the face check, and
 * re-sends the same request once with X-Identity-Challenge. Same idempotency key, so no double payment.
 */

export const IDENTITY_CHALLENGE_HEADER = "X-Identity-Challenge";

export interface IdentityChallenge {
  challengeId: string;
  reason: string;
  status?: string;
  message?: string;
}

type Handler = (challenge: IdentityChallenge) => Promise<string | null>;

let handler: Handler | null = null;
const inFlight = new Map<string, Promise<string | null>>();

export function setIdentityCheckHandler(h: Handler): () => void {
  handler = h;
  return () => {
    if (handler === h) handler = null;
  };
}

export function hasIdentityCheckHandler(): boolean {
  return handler !== null;
}

/** Requests that hit the same challenge at once share one face check. */
export function requestIdentityCheck(challenge: IdentityChallenge): Promise<string | null> {
  // An unspent pass for this exact action from this session: re-send with it, no second check.
  if (challenge.status === "PASSED") return Promise.resolve(challenge.challengeId);
  const h = handler;
  if (!h) return Promise.resolve(null);
  const running = inFlight.get(challenge.challengeId);
  if (running) return running;
  const p = h(challenge).catch(() => null).finally(() => inFlight.delete(challenge.challengeId));
  inFlight.set(challenge.challengeId, p);
  return p;
}

export async function readIdentityChallenge(res: Response): Promise<IdentityChallenge | null> {
  if (res.status !== 428) return null;
  try {
    const body = await res.clone().json();
    if (body?.code !== "IDENTITY_VERIFICATION_REQUIRED" || typeof body.challengeId !== "string") return null;
    return {
      challengeId: body.challengeId,
      reason: String(body.reason ?? ""),
      status: typeof body.status === "string" ? body.status : undefined,
      message: typeof body.message === "string" ? body.message : undefined,
    };
  } catch {
    return null;
  }
}
