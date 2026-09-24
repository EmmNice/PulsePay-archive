import type { ProviderName } from "./types/IPaymentProvider.js";
import { providersFor, type Capability } from "./config/ProviderCapabilities.js";

export interface ProviderChainOptions<T> {
  capability: Capability;

  attempt: (provider: ProviderName) => Promise<T>;

  canFallBack: (result: T) => boolean;

  isEligible?: (provider: ProviderName) => boolean;

  onFallback?: (info: { from: ProviderName; to: ProviderName; result: T }) => void;

  onSkip?: (provider: ProviderName) => void;

  providers?: ProviderName[];
}

export interface ProviderChainOutcome<T> {
  result: T;
  servedBy: ProviderName | null;
  attempted: ProviderName[];
  skipped: ProviderName[];
}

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
    const result = await opts.attempt(provider);

    if (!opts.canFallBack(result)) {
      return { result, servedBy: provider, attempted, skipped };
    }

    lastResult = result;
    lastProvider = provider;

    const next = chain.slice(chain.indexOf(provider) + 1).find(isEligible);
    if (next) opts.onFallback?.({ from: provider, to: next, result });
  }

  if (attempted.length === 0) {
    throw new NoEligibleProviderError(opts.capability, chain);
  }

  return { result: lastResult as T, servedBy: lastProvider, attempted, skipped };
}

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
