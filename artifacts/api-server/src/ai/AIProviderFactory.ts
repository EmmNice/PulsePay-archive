import { BedrockAdapter } from "./adapters/BedrockAdapter.js";
import { GeminiAdapter } from "./adapters/GeminiAdapter.js";
import { aiConfig } from "./config/AIConfig.js";
import type { AIProviderName, IAIProvider } from "./types/IAIProvider.js";

type AdapterConstructor = new () => IAIProvider;

class AIProviderFactoryImpl {
  private readonly registry = new Map<AIProviderName, AdapterConstructor>();
  private readonly instances = new Map<AIProviderName, IAIProvider>();

  constructor() {
    this.register("bedrock", BedrockAdapter);
    this.register("gemini", GeminiAdapter);
  }

  register(name: AIProviderName, AdapterClass: AdapterConstructor): void {
    this.registry.set(name, AdapterClass);
    this.instances.delete(name);
  }

  getProvider(name: AIProviderName): IAIProvider {
    const cached = this.instances.get(name);
    if (cached) return cached;

    const AdapterClass = this.registry.get(name);
    if (!AdapterClass) {
      throw new Error(
        `[AIProviderFactory] No adapter registered for provider: '${name}'. ` +
          `Registered providers: [${Array.from(this.registry.keys()).join(", ")}]`,
      );
    }

    const instance = new AdapterClass();
    this.instances.set(name, instance);
    return instance;
  }

  getActiveProvider(): IAIProvider {
    return this.getProvider(aiConfig.provider);
  }

  override(name: AIProviderName, instance: IAIProvider): void {
    this.instances.set(name, instance);
  }

  reset(): void {
    this.instances.clear();
  }

  listProviders(): AIProviderName[] {
    return Array.from(this.registry.keys());
  }
}

export const AIProviderFactory = new AIProviderFactoryImpl();
export type { AIProviderName };
