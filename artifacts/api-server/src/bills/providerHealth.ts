/**
 * A bill provider that is systematically failing must stop being asked first.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug this exists to fix
 *
 * Airtime, data, electricity and cable were ALL failing, on a deployment where VTpass vends every
 * one of them successfully — verified live against their sandbox: MTN airtime delivered, MTN data
 * delivered, Ikeja prepaid delivered with a real token, DStv delivered. The bills were never
 * reaching VTpass.
 *
 * The reason is the interaction between two individually-correct rules.
 *
 * `dispatchBill` walks the chain and may only fall through on `unconfigured`:
 *
 *     unconfigured → nothing was sent. Safe to try the next provider.
 *     delivered    → done.
 *     pending      → a vend was ACCEPTED. Retrying would double-spend.
 *     refunded     → the provider confirmed failure and already reversed the wallet.
 *
 * That rule is right and must not be widened. `refunded` in particular has to stay terminal: the
 * wallet has been credited back, so vending at a second provider would hand the customer the product
 * for free.
 *
 * But 9PSB is first in the default chain, and its VAS host on this deployment is a SANDBOX. A
 * sandbox that rejects a vend produces a definitive failure, which produces `refunded`, which is
 * terminal — so every bill was debited, rejected by 9PSB, refunded, and the healthy provider sitting
 * next in the chain was never asked. Nothing was lost, and nothing could be bought.
 *
 * This is the Spectranet trap one level up. That one was fixed by making 9PSB report `unconfigured`
 * for a network it does not SELL. It cannot be fixed the same way here, because 9PSB does sell
 * airtime and electricity — it simply cannot complete them right now.
 *
 * ## The fix: eligibility, not fallback
 *
 * `runProviderChain` already distinguishes "skipped" from "attempted", and its own documentation says
 * why that distinction is safe: *"A provider without credentials is SKIPPED rather than attempted,
 * which is not a fallback: nothing was tried, so there is nothing to double."*
 *
 * Being unhealthy is the same shape of fact as having no credentials. So a provider with a run of
 * definitive failures behind it is reported INELIGIBLE, the chain begins at the next one, and no vend
 * is attempted at the broken provider at all. No safety rule is relaxed and `canFallBack` is
 * untouched.
 *
 * ## What counts as a failure, and what deliberately does not
 *
 *   refunded      → a failure. The provider was asked and could not do it.
 *   delivered     → a success. Closes the breaker immediately.
 *   pending       → a success. The vend was accepted; the provider is working.
 *   unconfigured  → NEITHER, and this is the important one.
 *
 * `unconfigured` means "I do not carry this product" — 9PSB being asked for Smile, a VTpass data
 * bundle with no mapping. That is normal routing, not ill health. Counting it would open the breaker
 * on a provider that is working perfectly for everything it actually sells, and would take a healthy
 * primary offline the first time somebody bought a product only the fallback carries.
 *
 * ## Why in memory, and why that is enough
 *
 * The state is per process and lost on restart, exactly like `providerDiag`. A breaker is a
 * short-horizon routing hint, not a record: after a deploy the correct behaviour is to try the
 * primary again, which is what a cold start gives for free. Persisting it would mean a provider that
 * recovered during a deployment stayed shunned, and would add a database write to an already-failing
 * request path.
 *
 * ## The rule that stops this making things worse
 *
 * A breaker that can open on EVERY provider turns a degraded service into no service —
 * `runProviderChain` throws `NoEligibleProviderError` when nothing was attempted, and a bill route
 * would answer 500 instead of trying. So `isBillProviderUsable` refuses to shun a provider unless
 * some OTHER provider is both credentialed and healthy enough to take the work. A lone failing
 * provider keeps being asked, because failing at it is strictly better than refusing to try.
 */

/** Consecutive definitive failures before a provider is shunned. */
const FAILURE_THRESHOLD = Number.parseInt(process.env.BILL_BREAKER_THRESHOLD ?? "2", 10);

/**
 * How long a shunned provider is skipped before it gets one probe.
 *
 * Ten minutes. Long enough that a real outage is not re-probed on every request, short enough that a
 * provider which recovers is back in service without a deploy. Two, not three, for the threshold:
 * the cost of a false positive is being routed to a working fallback, and the cost of a false
 * negative is a customer who cannot pay a bill.
 */
const COOLDOWN_MS = Number.parseInt(process.env.BILL_BREAKER_COOLDOWN_MS ?? "600000", 10);

export type BillOutcomeStatus = "delivered" | "pending" | "refunded" | "unconfigured";

interface Health {
  consecutiveFailures: number;
  /** When the breaker opened. Null while closed. */
  openedAt: number | null;
  /** Set while a half-open probe is in flight, so only one request probes. */
  probing: boolean;
  lastFailureMessage?: string;
  lastOutcomeAt?: number;
  /**
   * Who the last counted decline belonged to.
   *
   * A streak only means something if it is made of DIFFERENT customers. One person working through
   * meter numbers that do not exist produces a run of declines that says nothing about the provider,
   * and counting each one is what took electricity down.
   */
  lastDeclineActor?: string;
}

const health = new Map<string, Health>();

/**
 * The breaker's scope: one provider, one bill KIND.
 *
 * It used to be one provider, full stop, and that turned a customer's typing mistake into an outage.
 * Two electricity declines — one customer trying two meter numbers that do not exist — shunned VTpass
 * for airtime, data, cable and electricity alike. VTpass is the only provider that can actually vend
 * electricity here (9PSB's VAS sandbox answers "Invalid Account number" for every meter), so the next
 * electricity payment found nothing eligible and was refunded with "no eligible provider" — on a
 * meter that had worked the day before.
 *
 * Per kind, because that is the granularity at which providers actually differ: 9PSB carries cable and
 * not electricity, and a provider being unable to sell one product says nothing about the others.
 */
function scopeKey(provider: string, kind?: string): string {
  return kind ? `${provider}@${kind}` : provider;
}

function entry(provider: string, kind?: string): Health {
  const key = scopeKey(provider, kind);
  let h = health.get(key);
  if (!h) {
    h = { consecutiveFailures: 0, openedAt: null, probing: false };
    health.set(key, h);
  }
  return h;
}

/** Every scope belonging to one provider, for the questions that are not about a single kind. */
function scopesOf(provider: string): Health[] {
  const out: Health[] = [];
  for (const [key, h] of health) {
    if (key === provider || key.startsWith(`${provider}@`)) out.push(h);
  }
  return out;
}

/** Exported for tests, so breaker state cannot leak between them. */
export function resetBillProviderHealth(): void {
  health.clear();
}

/**
 * Record what a provider did with a vend.
 *
 * Call this for every attempt, including the successful ones — a breaker that only ever hears about
 * failures cannot close, and would shun a provider permanently after one bad afternoon.
 */
export function recordBillOutcome(
  provider: string,
  status: BillOutcomeStatus,
  message?: string,
  opts: {
    /**
     * True when a `pending` came from SILENCE rather than acceptance — the provider did not answer
     * within its timeout and the requery timed out too.
     *
     * This flag is the difference between the breaker working and the breaker being decorative. It was
     * missing, and `pending` was counted as a success, so a provider that timed out on EVERY vend
     * looked perfectly healthy. Every bill kept going to it first, the customer's app waited out its
     * own 45-second request timeout, and the app showed "Not confirmed yet" — for airtime, for DStv,
     * for everything — while a healthy provider sat next in the chain and was never asked.
     */
    indeterminate?: boolean;
    /**
     * The bill kind this outcome was for. Scopes the breaker — see `scopeKey`.
     *
     * Optional only so existing callers and tests that ask about a provider as a whole keep working;
     * the vend path always supplies it.
     */
    kind?: string;
    /**
     * Who the attempt was for — the customer's wallet, not the meter or phone number.
     *
     * Used to refuse to count the same customer's declines twice. Deliberately not the meter number:
     * the incident that prompted this was one person trying two DIFFERENT invalid meters, which a
     * meter-keyed check would have counted as two independent failures, exactly as before.
     */
    actorKey?: string;
  } = {},
): void {
  const h = entry(provider, opts.kind);
  h.lastOutcomeAt = Date.now();
  h.probing = false;

  /*
   * "I do not carry this product" is not a health signal. See the docblock: counting it would take a
   * working primary offline the first time somebody bought something only the fallback sells.
   */
  if (status === "unconfigured") return;

  /*
   * ── A TIMEOUT OPENS THE BREAKER IMMEDIATELY ────────────────────────────────
   *
   * Not after a streak, unlike a decline. The two carry very different amounts of information:
   *
   *   a decline  may be about ONE customer — a wrong meter number, an unmapped bouquet. Shunning a
   *              provider on the first of those would reroute everybody's traffic because one person
   *              mistyped something, so it needs a second occurrence to look like a pattern.
   *   a timeout  is the provider not answering AT ALL. That is never customer-specific, and there is
   *              nothing to learn from a second one except by making another customer wait 45 seconds
   *              for a screen that says we do not know what happened to their money.
   *
   * So the threshold for silence is one. The next purchase goes straight to the working provider.
   */
  if (status === "pending" && opts.indeterminate) {
    h.consecutiveFailures = Math.max(h.consecutiveFailures + 1, FAILURE_THRESHOLD);
    h.lastFailureMessage = message ?? "no response (timeout)";
    const reopening = h.openedAt !== null;
    h.openedAt = Date.now();
    if (!reopening) {
      console.warn(
        `[BillHealth] ${provider} did not answer a vend within its timeout — shunning it for ` +
          `${Math.round(COOLDOWN_MS / 1000)}s so the chain starts at the next provider. A timeout is ` +
          `never customer-specific, so there is nothing to gain from waiting for a second one.`,
      );
    }
    return;
  }

  if (status === "delivered" || status === "pending") {
    if (h.openedAt !== null) {
      console.log(`[BillHealth] ${provider}${opts.kind ? `/${opts.kind}` : ""} recovered — breaker closed`);
    }
    h.consecutiveFailures = 0;
    h.openedAt = null;
    h.lastFailureMessage = undefined;
    h.lastDeclineActor = undefined;
    return;
  }

  // refunded — the provider was asked and could not do it.

  /*
   * ── ONE CUSTOMER IS ONE DATA POINT ─────────────────────────────────────────
   *
   * The threshold exists so that a decline needs "a second occurrence to look like a pattern". A
   * second attempt by the SAME customer is not that pattern, and treating it as one is what caused a
   * live outage: somebody tried two invalid meter numbers, VTpass declined both — correctly — and the
   * breaker concluded VTpass was broken. The next customer's valid meter was refunded without any
   * provider being asked.
   *
   * So a repeat decline from the same wallet refreshes the record but does not advance the count. Two
   * different customers failing at the same provider still opens it on the second, which is the case
   * the breaker is actually for.
   */
  if (opts.actorKey && h.lastDeclineActor === opts.actorKey) {
    h.lastFailureMessage = message;
    console.log(
      `[BillHealth] ${provider}${opts.kind ? `/${opts.kind}` : ""} declined again for the same ` +
        `customer — not counted toward the breaker. A repeat from one customer is one data point, ` +
        `usually a detail they are getting wrong, not a provider fault. Last: ${message ?? "(none)"}`,
    );
    return;
  }

  h.consecutiveFailures += 1;
  h.lastFailureMessage = message;
  if (opts.actorKey) h.lastDeclineActor = opts.actorKey;
  /*
   * `openedAt` is RESET on every failure past the threshold, not only on the first one.
   *
   * Without that, a failed half-open probe left `openedAt` at its original value — which is already
   * older than the cooldown — so `isBillProviderShunned` immediately handed out another probe, and
   * then another. A provider that was still broken would be probed by every request, and each probe
   * costs a customer a debit and a refund. The cooldown has to restart from the last failure, which is
   * what makes it a cooldown rather than a one-off delay.
   *
   * Caught by the "re-shuns immediately when the probe also fails" test.
   */
  if (h.consecutiveFailures >= FAILURE_THRESHOLD) {
    const reopening = h.openedAt !== null;
    h.openedAt = Date.now();
    if (reopening) return;
    console.warn(
      `[BillHealth] ${provider}${opts.kind ? `/${opts.kind}` : ""} failed ${h.consecutiveFailures} ` +
        `vends in a row for different customers — shunning it for ` +
        `${Math.round(COOLDOWN_MS / 1000)}s so the chain starts at the next provider. ` +
        `Last failure: ${message ?? "(no message)"}`,
    );
  }
}

/**
 * Is this provider currently shunned for this kind, ignoring whether anybody else could take the work?
 *
 * Addresses exactly one scope, and may hand out that scope's single half-open probe. `kind` omitted
 * addresses the unscoped bucket — which is what a caller asking about a provider in general means, and
 * what the tests for the probe latch use. For "shunned for anything at all", which must NOT spend a
 * probe belonging to one kind, use `isBillProviderShunnedForAnyKind`.
 */
export function isBillProviderShunned(provider: string, kind?: string): boolean {
  const h = health.get(scopeKey(provider, kind));
  if (!h || h.openedAt === null) return false;

  if (Date.now() - h.openedAt >= COOLDOWN_MS) {
    /*
     * Half-open: let exactly ONE request through to find out whether the provider is back. Letting
     * every request through at the end of the cooldown would send a burst at a provider that is
     * probably still broken, and each one costs a customer a debit-and-refund.
     */
    if (!h.probing) {
      h.probing = true;
      console.log(`[BillHealth] ${provider} cooldown elapsed — allowing one probe vend`);
      return false;
    }
    return true;
  }
  return true;
}

/**
 * Should the chain use this provider?
 *
 * `credentialed` is the provider's own credential check — the caller passes it in rather than this
 * module importing every provider, which would put a require cycle on the vend path.
 *
 * Refuses to shun the last usable provider. A breaker that opens on everything converts a degraded
 * service into an outage: `runProviderChain` throws when nothing was attempted, so the customer would
 * get a 500 instead of an attempt that might have worked.
 */
export function isBillProviderUsable(
  provider: string,
  chain: readonly string[],
  credentialed: (name: string) => boolean,
  /** The bill kind, so a provider shunned for electricity is still used for airtime. */
  kind?: string,
): boolean {
  if (!credentialed(provider)) return false;
  if (!isBillProviderShunned(provider, kind)) return true;

  const alternative = chain.some(
    (other) => other !== provider && credentialed(other) && !isBillProviderShunned(other, kind),
  );
  if (!alternative) {
    console.warn(
      `[BillHealth] ${provider} is unhealthy but no alternative provider is usable — asking it ` +
        `anyway, because failing at a provider is better than refusing to try.`,
    );
    return true;
  }
  return false;
}

/**
 * Is this provider shunned for ANY kind? Read-only.
 *
 * For diagnostics, which describe the provider as a whole and must not consume a half-open probe that
 * belongs to one kind — a readiness check that silently spent electricity's probe would change the
 * behaviour it was reporting on.
 */
export function isBillProviderShunnedForAnyKind(provider: string): boolean {
  return scopesOf(provider).some(
    (h) => h.openedAt !== null && Date.now() - h.openedAt < COOLDOWN_MS,
  );
}

/** For the readiness and diagnostic routes: what the breaker currently thinks. */
export function billProviderHealthSnapshot(): Record<
  string,
  { healthy: boolean; consecutiveFailures: number; shunnedForMs: number | null; lastFailure?: string }
> {
  const out: Record<
    string,
    { healthy: boolean; consecutiveFailures: number; shunnedForMs: number | null; lastFailure?: string }
  > = {};
  for (const [provider, h] of health) {
    out[provider] = {
      healthy: h.openedAt === null,
      consecutiveFailures: h.consecutiveFailures,
      shunnedForMs: h.openedAt === null ? null : Math.max(0, COOLDOWN_MS - (Date.now() - h.openedAt)),
      ...(h.lastFailureMessage ? { lastFailure: h.lastFailureMessage } : {}),
    };
  }
  return out;
}


/**
 * The whole routing picture, for the readiness endpoint.
 *
 * Takes `credentialed` as an argument for the same reason `isBillProviderUsable` does: this module
 * must not import the provider modules, or it would sit inside a require cycle on the vend path.
 *
 * Exists because "two providers and yet nothing works" was true AND undiagnosable from outside the
 * container. Readiness reported both providers as configured — correct, and useless: it said nothing
 * about every bill being offered to the one that could not complete a vend, and stopping there
 * because a definitive failure is terminal. This makes the routing decision itself observable.
 */
export function buildBillsRoutingSnapshot(
  chain: readonly string[],
  credentialed: (name: string) => boolean,
): {
  chain: string[];
  configured: string[];
  health: ReturnType<typeof billProviderHealthSnapshot>;
  wouldRouteTo: string | null;
} {
  /*
   * `wouldRouteTo` is computed with the SAME predicate a real vend uses, rather than re-deriving the
   * rule. A diagnostic that describes routing using its own copy of the logic is the kind that agrees
   * with itself and disagrees with production.
   *
   * Read-only: `isBillProviderShunned` can flip a half-open probe flag as a side effect, so the
   * snapshot deliberately does not call it for anything but the health map, which is built from
   * stored state.
   */
  /*
   * Cross-kind and read-only. The breaker is scoped per kind now, so a snapshot that asked the
   * kind-less question would report an unscoped bucket the vend path never writes to — i.e. it would
   * always say everything is healthy. And it must not consume a probe: see
   * `isBillProviderShunnedForAnyKind`.
   */
  const usable = chain.filter(
    (p) => credentialed(p) && !isBillProviderShunnedForAnyKind(p),
  );
  return {
    chain: [...chain],
    configured: chain.filter(credentialed),
    health: billProviderHealthSnapshot(),
    wouldRouteTo: usable[0] ?? null,
  };
}
