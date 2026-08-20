/**
 * Generic primary→fallback routing for any capability.
 *
 * ## Why this exists
 *
 * `bills.ts` contained the only fallback logic in the codebase, and it named its
 * two vendors directly (`psb.deliverBill` primary, `flw.deliverBill` fallback,
 * selected by `MODE === "flutterwave"` comparisons). The *policy* buried in that
 * function is valuable and correct; the vendor names in it are not. This module
 * keeps the policy and removes the names.
 *
 * ## THE SAFETY RULE — read this before changing anything here
 *
 * Falling back means asking a SECOND provider to do the same money-moving thing.
 * That is only ever safe when the first provider provably did NOT attempt it.
 * Two consequences, both deliberate:
 *
 *   1. `canFallBack(result)` must return true ONLY for a result that proves no
 *      attempt was made. For bills that is the single status `"unconfigured"`
 *      (the provider is disabled or the product is unmapped, so no request was
 *      ever sent). `delivered`, `refunded` and `pending` all mean the primary
 *      owns the outcome — retrying elsewhere would double-spend. Never widen it.
 *
 *   2. **A THROWN error does NOT fall back.** It propagates. A timeout, a socket
 *      reset or a 500 tells us nothing about whether the provider began work; a
 *      vend may be in flight. Treating an exception as "safe to retry elsewhere"
 *      is the most likely way to charge a customer twice, so this module refuses
 *      to do it. Callers that genuinely know an exception is safe to retry must
 *      convert it into a value their `canFallBack` recognises — an explicit,
 *      reviewable decision at the call site rather than a default here.
 *
 * This mirrors the behaviour of the code it replaces: the old `dispatchBill`
 * awaited the primary and let exceptions propagate untouched.
 */

import type { ProviderName } from "./types/IPaymentProvider.js";
import { providersFor, type Capability } from "./config/ProviderCapabilities.js";

export interface ProviderChainOptions<T> {
  /** Which capability is being served — determines the configured order. */
  capability: Capability;

  /** Perform the operation against one provider. */
  attempt: (provider: ProviderName) => Promise<T>;

  /**
   * Is this result safe to retry on the NEXT provider?
   *
   * Must be true only when the attempted provider provably did nothing. See the
   * safety rule above.
   */
  canFallBack: (result: T) => boolean;

  /**
   * Is this provider usable at all right now (credentials present, etc.)?
   *
   * An ineligible provider is skipped WITHOUT being attempted, which is not a
   * fallback — nothing was tried, so no double-spend is possible. Defaults to
   * "everyone is eligible".
   */
  isEligible?: (provider: ProviderName) => boolean;

  /** Observability hook: called when moving from one provider to the next. */
  onFallback?: (info: { from: ProviderName; to: ProviderName; result: T }) => void;

  /** Observability hook: called when a provider is skipped as ineligible. */
  onSkip?: (provider: ProviderName) => void;

  /** Optional override of the configured order — tests and explicit callers only. */
  providers?: ProviderName[];
}

export interface ProviderChainOutcome<T> {
  /** The result from whichever provider finally handled it. */
  result: T;
  /** Who produced `result`. Null when no provider was eligible. */
  servedBy: ProviderName | null;
  /** Providers attempted, in order. */
  attempted: ProviderName[];
  /** Providers skipped as ineligible. */
  skipped: ProviderName[];
}

/**
 * Run an operation through the configured provider chain.
 *
 * Returns the first result that `canFallBack` does not mark as retryable. If
 * every eligible provider returns a retryable result, the LAST result is
 * returned — the caller then decides what that means (bills, for example, treats
 * a final `"unconfigured"` as "refund the customer, nobody could vend").
 *
 * Throws `NoEligibleProviderError` when nothing was eligible, because that is a
 * configuration fault and must not be mistaken for a provider outcome.
 */
export async function runProviderChain<T>(
  opts: ProviderChainOptions<T>,
): Promise<ProviderChainOutcome<T>> {
  const chain = opts.providers ?? providersFor(opts.capability);
  const isEligible = opts.isEligible ?? (() => true);

  const attempted: ProviderName[] = [];
  const skipped: ProviderName[] = [];
  let lastResult: T | undefined;
  let lastProvider: ProviderName | null = null;

  for (const provider of chain) {
    if (!isEligible(provider)) {
      skipped.push(provider);
      opts.onSkip?.(provider);
      continue;
    }

    attempted.push(provider);
    // Deliberately unguarded: an exception propagates rather than falling back.
    // See the safety rule in this file's header.
    const result = await opts.attempt(provider);

    if (!opts.canFallBack(result)) {
      return { result, servedBy: provider, attempted, skipped };
    }

    // Safe to try the next provider — this one provably did nothing.
    lastResult = result;
    lastProvider = provider;

    const next = chain.slice(chain.indexOf(provider) + 1).find(isEligible);
    if (next) opts.onFallback?.({ from: provider, to: next, result });
  }

  if (attempted.length === 0) {
    throw new NoEligibleProviderError(opts.capability, chain);
  }

  // Every provider declined without attempting. Hand back the last result.
  return { result: lastResult as T, servedBy: lastProvider, attempted, skipped };
}

/**
 * No configured provider could even be attempted.
 *
 * Its own error type so a caller can distinguish "the platform is misconfigured"
 * from "the provider tried and failed" — those need different operator responses,
 * and conflating them is how a configuration mistake gets reported to a customer
 * as a payment failure.
 */
export class NoEligibleProviderError extends Error {
  readonly capability: Capability;
  readonly configured: ProviderName[];

  constructor(capability: Capability, configured: ProviderName[]) {
    super(
      `No eligible provider for capability "${capability}". Configured chain: ` +
        `[${configured.join(", ")}] — every one was skipped as unusable (missing credentials?).`,
    );
    this.name = "NoEligibleProviderError";
    this.capability = capability;
    this.configured = configured;
  }
}
