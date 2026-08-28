/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Replay 9PSB's documented upgrade webhooks against ourselves. Never production.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## Why this exists
 *
 * 9PSB's instruction was literal: *"Please simulate this on your end."* Their sandbox
 * does not approve a wallet upgrade — submissions report "Your request is now under
 * review" indefinitely — so the `Completed` and `Declined` branches of the Tier 2
 * flow have never executed against a real delivery. They gave us the exact payloads
 * instead, and expect us to drive them ourselves.
 *
 * Those branches do consequential things: grant a tier, raise a balance cap, unlock a
 * virtual card, re-rate compliance risk, notify the customer. Their first real
 * execution should not be against a live customer at go-live.
 *
 * ## Why it posts to itself over the loopback instead of calling the handler
 *
 * Calling `applyAccountUpgrade` directly would test the promotion and skip everything
 * that makes a webhook safe — the receipt log, the authentication, the
 * `UNIQUE(provider, event_ref)` idempotency mutex, the `confirm()` re-check against
 * `upgrade_status`, the ack shape. Those are the parts most likely to be wrong, and a
 * simulation that avoids them proves the least interesting half.
 *
 * So the request goes over HTTP to this process's own webhook URL, carrying a real
 * `Authorization: Basic` header built from the same `PSB_WEBHOOK_USERNAME` /
 * `PSB_WEBHOOK_PASSWORD` 9PSB use. Exactly one thing differs from a genuine delivery:
 * who dialled. Everything after the socket is identical, including the possibility of
 * failing.
 *
 * ## What it deliberately cannot do
 *
 * Money. There is no credit or reversal simulation here, and that is not an omission
 * to be filled in later. A tool that fabricates an inbound credit is a tool that
 * creates naira from nothing, and the only thing standing between a non-production
 * build of it and a production one is which environment variable was set. The upgrade
 * events change KYC state, which an administrator can already change by hand through
 * the KYC Tier Override — so this grants no capability that did not exist, it only
 * exercises the path.
 */

import { isProduction } from "./env";

/** The two upgrade outcomes 9PSB documented. Money events are refused, by design. */
export type SimulatableEvent = "upgrade_completed" | "upgrade_declined";

export interface SimulationResult {
  /** The payload we sent, so it can be compared against 9PSB's documentation. */
  payload: Record<string, unknown>;
  /** HTTP status our own webhook endpoint answered with. */
  status: number;
  /** Parsed response body — should be 9PSB's expected ack shape on success. */
  body: unknown;
  /** Whether the body matches the ack 9PSB require. */
  ackShapeCorrect: boolean;
}

/**
 * 9PSB's documented `Completed` webhook body.
 *
 * Verbatim from their integration message, including the camelCase `accountNumber`
 * that distinguishes an upgrade from a money event, and the "Account upgraded to
 * tierX" wording that `parsePsbUpgradedTier` reads the granted tier out of.
 */
function completedPayload(accountNumber: string, tier: 2 | 3): Record<string, unknown> {
  return {
    accountNumber,
    status: "Completed",
    message: `Account upgraded to tier${tier}`,
  };
}

/**
 * 9PSB's documented `Declined` webhook body.
 *
 * `message` is free text on their side ("Reason for the decline...."), which is why
 * the classifier tests for refusal before approval — a reason can contain the word
 * "completed".
 */
function declinedPayload(accountNumber: string, reason: string): Record<string, unknown> {
  return {
    accountNumber,
    status: "Declined",
    message: reason,
  };
}

/** The ack 9PSB expect. Compared, not just logged — a wrong shape means retries. */
const EXPECTED_ACK = { success: true, status: "success", code: "00", message: "Acknowledged" };

function ackMatches(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    b.success === EXPECTED_ACK.success &&
    b.status === EXPECTED_ACK.status &&
    b.code === EXPECTED_ACK.code &&
    b.message === EXPECTED_ACK.message
  );
}

export class SimulationRefused extends Error {}

/**
 * Post one of 9PSB's documented upgrade webhooks to this process's own endpoint.
 *
 * Throws `SimulationRefused` rather than returning an error result when the
 * environment or configuration forbids it, so a caller cannot mistake a refusal for a
 * delivery that merely failed.
 */
export async function simulatePsbUpgradeWebhook(opts: {
  event: SimulatableEvent;
  accountNumber: string;
  /** Which tier the completion grants. 9PSB's message states it; default 2. */
  tier?: 2 | 3;
  /** Decline reason, for the declined event. */
  reason?: string;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  port?: string | number;
}): Promise<SimulationResult> {
  /*
   * Production is refused before anything else is even read.
   *
   * Not because promoting a tier is beyond an administrator — the KYC Tier Override
   * already does that, deliberately and with an audit trail. It is refused because
   * this route would write a row into the webhook RECEIPT LOG that is
   * indistinguishable from a real 9PSB delivery. That log is the evidence used to
   * answer "did the provider tell us, and when" during a dispute or an audit. A tool
   * that can forge entries in it destroys the value of every genuine entry.
   */
  if (isProduction) {
    throw new SimulationRefused(
      "Webhook simulation is refused in production. It would write a forged entry into " +
        "the webhook receipt log, which is the evidence used to establish what 9PSB told " +
        "us and when. Use the KYC Tier Override to change a customer's tier by hand — it " +
        "does so openly and leaves an audit record that says so.",
    );
  }

  const username = process.env.PSB_WEBHOOK_USERNAME;
  const password = process.env.PSB_WEBHOOK_PASSWORD;
  if (!username || !password) {
    /*
     * No credentials means the real endpoint would reject us — it fails CLOSED, which
     * is correct. Said plainly here rather than surfacing as a puzzling 401, because a
     * 401 from your own server invites the assumption that the simulator is broken.
     */
    throw new SimulationRefused(
      "PSB_WEBHOOK_USERNAME / PSB_WEBHOOK_PASSWORD are not configured, so the webhook " +
        "endpoint cannot authenticate this request. It fails closed by design.",
    );
  }

  const accountNumber = String(opts.accountNumber ?? "").trim();
  if (!/^\d{10}$/.test(accountNumber)) {
    throw new SimulationRefused("accountNumber must be the customer's 10-digit 9PSB account number.");
  }

  const payload =
    opts.event === "upgrade_completed"
      ? completedPayload(accountNumber, opts.tier ?? 2)
      : declinedPayload(
          accountNumber,
          opts.reason?.trim() || "Simulated decline — ID document was not legible.",
        );

  const port = String(opts.port ?? process.env.PORT ?? 5000);
  /*
   * 127.0.0.1, not the public hostname.
   *
   * Loopback keeps the request inside this process rather than looping out through the
   * load balancer and back, which would depend on external DNS and TLS to test our own
   * handler. It also means `webhookIpAllowlist` sees a local address rather than a
   * spoofable forwarded one.
   */
  const url = `http://127.0.0.1:${port}/api/webhooks/psb`;
  const doFetch = opts.fetchImpl ?? fetch;

  const res = await doFetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // The same credential 9PSB present. Nothing about the authentication path is
      // bypassed; we simply hold the key too.
      authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    },
    body: JSON.stringify(payload),
  });

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = { parseError: "response was not JSON" };
  }

  return {
    payload,
    status: res.status,
    body,
    ackShapeCorrect: ackMatches(body),
  };
}
