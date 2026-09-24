import { isProduction } from "../env.js";
import { biometricConfig } from "./config/BiometricConfig.js";
import { MockFacialProvider } from "./adapters/MockFacialProvider.js";
import { PsbFacialProvider } from "./adapters/PsbFacialProvider.js";
import {
  FacialVerificationError,
  type FacialProviderName,
  type IFacialVerificationProvider,
} from "./types/IFacialVerificationProvider.js";

const instances = new Map<FacialProviderName, IFacialVerificationProvider>();

let overridden: IFacialVerificationProvider | null = null;

function build(name: FacialProviderName): IFacialVerificationProvider {
  switch (name) {
    case "mock":
      if (isProduction || !biometricConfig.mockAllowed) {
        throw new FacialVerificationError(
          "The mock facial provider is not available in production",
          "NOT_CONFIGURED",
        );
      }
      return new MockFacialProvider();
    case "9psb":
      return new PsbFacialProvider();
    default: {
      const exhaustive: never = name;
      throw new FacialVerificationError(`Unknown facial provider: ${String(exhaustive)}`, "NOT_CONFIGURED");
    }
  }
}

export function getFacialProvider(): IFacialVerificationProvider {
  if (overridden) return overridden;
  const name = biometricConfig.provider;
  let instance = instances.get(name);
  if (!instance) {
    instance = build(name);
    instances.set(name, instance);
  }
  return instance;
}

export function overrideFacialProvider(provider: IFacialVerificationProvider): void {
  overridden = provider;
}

export function resetFacialProvider(): void {
  overridden = null;
  instances.clear();
}
