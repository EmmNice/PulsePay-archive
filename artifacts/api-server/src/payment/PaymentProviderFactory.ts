import type { IPaymentProvider, ProviderName } from "./types/IPaymentProvider.js";
import { PsbAdapter } from "./adapters/PsbAdapter.js";
import { FlutterwaveAdapter } from "./adapters/FlutterwaveAdapter.js";
import { SwervAdapter } from "./adapters/SwervAdapter.js";

type AdapterConstructor = new () => IPaymentProvider;

class PaymentProviderFactoryImpl {
  private readonly registry = new Map<ProviderName, AdapterConstructor>();

  private readonly instances = new Map<ProviderName, IPaymentProvider>();

  constructor() {
    this.register("psb", PsbAdapter);
    this.register("swerv", SwervAdapter);
    this.register("flutterwave", FlutterwaveAdapter);
  }

  register(name: ProviderName, AdapterClass: AdapterConstructor): void {
    this.registry.set(name, AdapterClass);
    this.instances.delete(name);
  }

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

  override(name: ProviderName, instance: IPaymentProvider): void {
    this.instances.set(name, instance);
  }

  reset(): void {
    this.instances.clear();
  }

  listProviders(): ProviderName[] {
    return Array.from(this.registry.keys());
  }
}

export const PaymentProviderFactory = new PaymentProviderFactoryImpl();

export type { ProviderName };
