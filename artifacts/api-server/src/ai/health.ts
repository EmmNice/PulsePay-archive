import type { AIError } from "./types/errors.js";
import type { AIHealth } from "./types/dtos.js";

/**
 * Observed provider liveness.
 *
 * Health has to mean "the last real call worked", not "a credential exists in
 * the environment". Reporting the latter is what previously let the support
 * screen advertise an assistant that was failing every request, because an
 * invalid API key is configured just as thoroughly as a valid one.
 *
 * In-memory and per-process: it describes what this instance has just observed,
 * which is exactly the question the status endpoint is asking. Nothing here is
 * durable state and nothing depends on it being shared between replicas.
 */
export class ProviderHealthTracker {
  /** How long a failure keeps the provider marked unreachable. */
  private static readonly FAILURE_TTL_MS = 5 * 60 * 1000;

  private lastFailureAt: number | null = null;
  private lastFailureMessage: string | null = null;
  private lastFailureCode: string | null = null;

  constructor(private readonly provider: string) {}

  recordSuccess(): void {
    // Clear immediately: a working call is stronger evidence than a stale failure.
    this.lastFailureAt = null;
    this.lastFailureMessage = null;
    this.lastFailureCode = null;
  }

  recordFailure(err: AIError | Error): void {
    this.lastFailureAt = Date.now();
    this.lastFailureMessage = err.message;
    this.lastFailureCode = (err as AIError).code ?? null;
  }

  /**
   * A transient blip must not pin the provider off forever, so failures expire.
   * Configuration faults (bad model id, rejected credentials) will simply be
   * re-observed on the next call and re-mark it.
   */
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
