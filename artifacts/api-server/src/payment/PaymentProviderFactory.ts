/**
 * PaymentProviderFactory — Registry and instantiator for all provider adapters.
 *
 * Rules:
 *   1. Business logic and service layers MUST resolve adapters via this factory.
 *      Direct instantiation of adapter classes is forbidden outside of tests.
 *   2. Adapters are singletons — the factory caches one instance per provider.
 *   3. To add a new gateway: implement IPaymentProvider, register it here.
 *      No other file needs to change. See PAYMENT_README.md for the full guide.
 */

import type { IPaymentProvider, ProviderName } from "./types/IPaymentProvider.js";
import { AllaweeAdapter } from "./adapters/AllaweeAdapter.js";
import { PsbAdapter } from "./adapters/PsbAdapter.js";
import { FlutterwaveAdapter } from "./adapters/FlutterwaveAdapter.js";
import { SwervAdapter } from "./adapters/SwervAdapter.js";

type AdapterConstructor = new () => IPaymentProvider;

class PaymentProviderFactoryImpl {
  /** Maps provider names to their adapter constructors */
  private readonly registry = new Map<ProviderName, AdapterConstructor>();

  /** Singleton cache — one instance per provider */
  private readonly instances = new Map<ProviderName, IPaymentProvider>();

  constructor() {
    // Register all built-in providers.
    // 9PSB is the primary banking provider, and — as of 2026-08-19 — the
    // intended issuer of NGN virtual cards (not yet live; see
    // IPaymentProvider.ts's ProviderName doc and cards/provider-routing.ts).
    // Allawee and Swerv both issue USD virtual cards; which one is used is a
    // routing decision (PROVIDER_CARD_ISSUING_USD), not a registration one.
    // Flutterwave is the fallback for card funding + bills only.
    this.register("psb", PsbAdapter);
    this.register("allawee", AllaweeAdapter);
    this.register("swerv", SwervAdapter);
    this.register("flutterwave", FlutterwaveAdapter);
  }

  /**
   * Register a new provider adapter.
   * Call this from your integration module before calling `getProvider`.
   *
   * Example:
   *   PaymentProviderFactory.register("mock", MockPaymentProvider);
   */
  register(name: ProviderName, AdapterClass: AdapterConstructor): void {
    this.registry.set(name, AdapterClass);
    // Invalidate cached instance if re-registering (useful in tests)
    this.instances.delete(name);
  }

  /**
   * Resolve and return the singleton adapter for the given provider name.
   * Throws if the provider has not been registered.
   */
  getProvider(name: ProviderName): IPaymentProvider {
    const cached = this.instances.get(name);
    if (cached) return cached;

    const AdapterClass = this.registry.get(name);
    if (!AdapterClass) {
      throw new Error(
        `[PaymentProviderFactory] No adapter registered for provider: '${name}'. ` +
          `Registered providers: [${Array.from(this.registry.keys()).join(", ")}]`,
      );
    }

    const instance = new AdapterClass();
    this.instances.set(name, instance);
    return instance;
  }

  /** Swap the adapter for a provider — useful in unit tests with mock providers. */
  override(name: ProviderName, instance: IPaymentProvider): void {
    this.instances.set(name, instance);
  }

  /** Reset overrides — call in test teardown. */
  reset(): void {
    this.instances.clear();
  }

  /** Returns names of all registered providers. */
  listProviders(): ProviderName[] {
    return Array.from(this.registry.keys());
  }
}

/**
 * The singleton factory instance used across the entire application.
 * Import this — do NOT construct a new PaymentProviderFactoryImpl.
 */
export const PaymentProviderFactory = new PaymentProviderFactoryImpl();

// Re-export type for consumers that need it without importing the full interface
export type { ProviderName };
