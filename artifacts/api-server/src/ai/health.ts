import type { AIError } from "./types/errors.js";
import type { AIHealth } from "./types/dtos.js";

export class ProviderHealthTracker {
  private static readonly FAILURE_TTL_MS = 5 * 60 * 1000;

  private lastFailureAt: number | null = null;
  private lastFailureMessage: string | null = null;
  private lastFailureCode: string | null = null;

  constructor(private readonly provider: string) {}

  recordSuccess(): void {
    this.lastFailureAt = null;
    this.lastFailureMessage = null;
    this.lastFailureCode = null;
  }

  recordFailure(err: AIError | Error): void {
    this.lastFailureAt = Date.now();
    this.lastFailureMessage = err.message;
    this.lastFailureCode = (err as AIError).code ?? null;
  }

  private failedRecently(): boolean {
    return (
      this.lastFailureAt !== null &&
      Date.now() - this.lastFailureAt < ProviderHealthTracker.FAILURE_TTL_MS
    );
  }

  snapshot(opts: {
    configured: boolean;
    models: { general: string | null; fin: string | null };
  }): AIHealth {
    const recent = this.failedRecently();
    return {
      provider: this.provider,
      configured: opts.configured,
      reachable: opts.configured && !recent,
      models: opts.models,
      lastFailureAt: recent ? new Date(this.lastFailureAt!).toISOString() : null,
      lastFailureMessage: recent ? this.lastFailureMessage : null,
      lastFailureCode: recent ? this.lastFailureCode : null,
    };
  }
}
