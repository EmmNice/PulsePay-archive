import { isProduction } from "./env";

export type SimulatableEvent = "upgrade_completed" | "upgrade_declined";

export interface SimulationResult {
  payload: Record<string, unknown>;
  status: number;
  body: unknown;
  ackShapeCorrect: boolean;
}

function completedPayload(accountNumber: string, tier: 2 | 3): Record<string, unknown> {
  return {
    accountNumber,
    status: "Completed",
    message: `Account upgraded to tier${tier}`,
  };
}

function declinedPayload(accountNumber: string, reason: string): Record<string, unknown> {
  return {
    accountNumber,
    status: "Declined",
    message: reason,
  };
}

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

export async function simulatePsbUpgradeWebhook(opts: {
  event: SimulatableEvent;
  accountNumber: string;
  tier?: 2 | 3;
  reason?: string;
  fetchImpl?: typeof fetch;
  port?: string | number;
}): Promise<SimulationResult> {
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
  const url = `http://127.0.0.1:${port}/api/webhooks/psb`;
  const doFetch = opts.fetchImpl ?? fetch;

  const res = await doFetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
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
