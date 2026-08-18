/**
 * Payout egress.
 *
 * WHY PAYOUTS NEED THEIR OWN TRANSPORT
 *
 *   Flutterwave requires the calling IP to be whitelisted before it will process a
 *   transfer. Collections do not have that requirement, so only the payout path is
 *   affected — and the platform runs where outbound IPs are not static by default.
 *
 *   Isolating egress here means adding a fixed-IP proxy later is a configuration
 *   change: no payment-engine edit, and no change to the merchant-facing payout API.
 *   `FLW-EGRESS-IP`.
 *
 * WHY WHITELISTING IS ASSERTED BY AN OPERATOR RATHER THAN DETECTED
 *
 *   There is no way to ask Flutterwave whether our IP is on their list. Trying a
 *   real transfer to find out would move real money. So an operator sets
 *   `COLLECT_FLW_EGRESS_WHITELISTED=true` once they have confirmed it, and the
 *   default is false.
 *
 *   The default matters: with it, an unconfigured deployment parks payouts in
 *   `blocked_infrastructure` with a named reason. They are visible, resumable and
 *   auditable — never silently dropped, and never marked paid.
 */
import type { FlutterwaveSettings } from "../../../config/flutterwave.js";
import { optionalString } from "../../../config/env.js";
import type { FetchLike } from "../v3/client.js";

export interface EgressTransport {
  readonly mode: "direct" | "proxy";
  /** The transport payout calls must use. */
  readonly fetch: FetchLike;
  /**
   * Whether a payout may be attempted at all.
   *
   * False parks the payout rather than failing it: a payout that was never sent is
   * not a failed payout, and recording it as one would be wrong in the merchant's
   * ledger.
   */
  readonly payoutReady: boolean;
  /** Named reason, written to `payouts.blocked_reason` when not ready. */
  readonly blockedReason: string | null;
}

/** Whether an operator has confirmed the egress IP is whitelisted. */
export function egressWhitelisted(): boolean {
  return (optionalString("COLLECT_FLW_EGRESS_WHITELISTED") ?? "false").toLowerCase() === "true";
}

/**
 * Build the egress transport.
 *
 * `baseFetch` is injected so tests drive it without a network and so a proxy
 * implementation can wrap it without this module knowing how.
 */
export function createEgressTransport(
  settings: FlutterwaveSettings,
  baseFetch: FetchLike,
  whitelisted: boolean = egressWhitelisted(),
): EgressTransport {
  if (settings.egress.mode === "proxy") {
    const proxyUrl = settings.egress.proxyUrl;
    if (!proxyUrl) {
      return {
        mode: "proxy",
        fetch: baseFetch,
        payoutReady: false,
        blockedReason:
          "FLW-EGRESS-IP: COLLECT_FLW_EGRESS_MODE is \"proxy\" but " +
          "COLLECT_FLW_EGRESS_PROXY_URL is not set.",
      };
    }

    return {
      mode: "proxy",
      /*
       * The proxy is not implemented here, deliberately.
       *
       * Which mechanism it is — an HTTP CONNECT proxy, a NAT gateway, a
       * provider-specific static-egress feature — is an infrastructure decision
       * that has not been made. Writing one now would mean guessing at its shape,
       * and a wrong guess in the payout path is worse than an honest refusal.
       *
       * TODO(BLOCKED-FLW-EGRESS-IP): implement the chosen transport. The seam is
       * this function, so nothing outside it changes. Steps are in
       * docs/payment-collection/EXTERNAL-DEPENDENCIES.md → FLW-EGRESS-IP.
       */
      fetch: baseFetch,
      payoutReady: false,
      blockedReason:
        "FLW-EGRESS-IP: proxy egress is configured but the transport is not implemented. " +
        "Payouts are parked rather than sent through an unverified path.",
    };
  }

  if (!whitelisted) {
    return {
      mode: "direct",
      fetch: baseFetch,
      payoutReady: false,
      blockedReason:
        "FLW-EGRESS-IP: the outbound IP has not been confirmed as whitelisted on the " +
        "Flutterwave account. Set COLLECT_FLW_EGRESS_WHITELISTED=true once it has been, " +
        "or configure proxy egress.",
    };
  }

  return { mode: "direct", fetch: baseFetch, payoutReady: true, blockedReason: null };
}
