/**
 * Provider selection.
 *
 * The only place the concrete provider is chosen. Everything else takes a
 * `CollectionProvider`, which is what keeps a second provider to a new directory.
 *
 * FAILS CLOSED IN EVERY DIRECTION. Missing credentials, an unchosen merchant
 * structure, or a key that contradicts the environment all produce a provider that
 * refuses every call with a named reason. None of them produces a default, because
 * each of those defaults would be a business decision disguised as a fallback:
 * guessing the merchant structure decides where merchants' money goes.
 */
import { type CollectionProvider } from "./CollectionProvider.js";
import {
  FlutterwaveProvider,
  UnconfiguredFlutterwaveProvider,
} from "./flutterwave/FlutterwaveProvider.js";
import { createEgressTransport } from "./flutterwave/egress/transport.js";
import { strategyFor } from "./flutterwave/strategies/index.js";
import { nodeFetch, type FetchLike } from "./flutterwave/v3/client.js";
import {
  type MerchantStructure,
  KeyEnvironmentMismatchError,
  merchantStructureOrNull,
  readFlutterwaveConfig,
} from "../config/flutterwave.js";
import { type DataEnvironment, appEnvironment, dataEnvironment } from "../config/env.js";

export interface ProviderFactoryOptions {
  readonly environment?: DataEnvironment;
  /** Injected in tests, and by the egress transport for payout traffic. */
  readonly fetchImpl?: FetchLike;
  /** Overrides the configured structure. Tests only. */
  readonly structure?: MerchantStructure;
  /** Overrides operator confirmation of IP whitelisting. Tests only. */
  readonly egressWhitelisted?: boolean;
}

export function createCollectionProvider(
  options: ProviderFactoryOptions = {},
): CollectionProvider {
  const environment = options.environment ?? dataEnvironment(appEnvironment());
  const fetchImpl = options.fetchImpl ?? nodeFetch;

  let config;
  try {
    config = readFlutterwaveConfig(environment);
  } catch (error) {
    if (error instanceof KeyEnvironmentMismatchError) {
      /*
       * A key that contradicts the environment is a refusal, not a crash.
       *
       * Crashing would take down collections, the dashboard and the admin panel over
       * a credential problem. Refusing every provider call keeps the rest of the
       * platform serving while making the misconfiguration loud and specific —
       * and, critically, makes it impossible to transact with the wrong key.
       */
      return new UnconfiguredFlutterwaveProvider(environment, error.message, [
        "COLLECT_FLW_SECRET_KEY",
      ]);
    }
    throw error;
  }

  if (!config.configured) {
    return new UnconfiguredFlutterwaveProvider(environment, config.reason, config.missing);
  }

  const structure = options.structure ?? merchantStructureOrNull();
  if (!structure) {
    // No default. Which structure is in use determines where merchants' money goes;
    // guessing it would be a business decision made by omission.
    return new UnconfiguredFlutterwaveProvider(
      environment,
      "COLLECT_FLW_MERCHANT_STRUCTURE is not set, so how a merchant is represented at " +
        "Flutterwave is undecided. There is deliberately no default: the choice determines " +
        "whether PulsePay holds merchant funds. " +
        "See docs/payment-collection/EXTERNAL-DEPENDENCIES.md → FLW-MERCHANT-STRUCTURE.",
      ["COLLECT_FLW_MERCHANT_STRUCTURE"],
    );
  }

  return new FlutterwaveProvider({
    credentials: config.credentials,
    settings: config.settings,
    strategy: strategyFor(structure),
    egress: createEgressTransport(config.settings, fetchImpl, options.egressWhitelisted),
    fetchImpl,
  });
}
