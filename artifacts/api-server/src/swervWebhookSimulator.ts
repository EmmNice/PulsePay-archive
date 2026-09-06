/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Replay Swerv's documented card webhooks against ourselves. Never production.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## Why this exists
 *
 * Swerv's sandbox does not let us trigger `card.transaction` or `card.charges` ourselves.
 * Their team can inject test events on request, and their only self-service simulator —
 * `POST /collections/{id}/credit` — is for collection accounts, which PulsePay does not
 * integrate at all.
 *
 * That left three consequential branches never executed against a real delivery:
 *
 *   · the WITHDRAW settlement, which is the ONLY authoritative confirmation that a card
 *     withdrawal succeeded, and which credits the customer's wallet
 *   · the decline-fee charge, which records a provider cost and decides whether a customer
 *     is billed a failed-transaction fee
 *   · a declined card transaction, which feeds the repeated-failure protective freeze
 *
 * Waiting on the provider to exercise those was the wrong call. Swerv has given us every
 * discriminator needed to build a faithful delivery ourselves — `category`, `status`, `type`,
 * `transaction_id`, `charge_type`, `funding_source` — and, critically, standard card webhooks
 * are authenticated by a STATIC `X-SWERV-SECRET` header over HTTPS with no body signature and
 * no timestamp. We hold that secret, so we can construct a byte-valid delivery. Nothing about
 * the authentication path is bypassed; we simply hold the key too.
 *
 * This mirrors `psbWebhookSimulator.ts`, which exists for the same reason and after the same
 * instruction from a different provider ("please simulate this on your end").
 *
 * ## Why it posts to itself over the loopback instead of calling the handler
 *
 * Calling `settlePendingWithdrawal` directly would test the settlement and skip everything
 * that makes a webhook safe: the shared-secret check, the IP allowlist, the
 * `card_webhook_events` idempotency mutex, the claim/release semantics, the ack shape. Those
 * are the parts most likely to be wrong, and a simulation that avoids them proves the least
 * interesting half.
 *
 * The request goes over HTTP to this process's own webhook URL carrying a real
 * `X-SWERV-SECRET`. Exactly one thing differs from a genuine delivery: who dialled.
 *
 * ## Why a MONEY event is allowed here when the 9PSB simulator refuses one
 *
 * `psbWebhookSimulator` refuses money events absolutely, and the reasoning is sound: a tool
 * that fabricates an inbound credit is a tool that creates naira from nothing.
 *
 * A Swerv WITHDRAW settlement is different in kind, and the difference is structural rather
 * than a judgement call. It cannot create value — it can only advance a withdrawal that a real
 * customer already authorised and that has ALREADY debited the card:
 *
 *   · `matchPendingWithdrawal` returns `NO_PENDING` when there is nothing to settle, so a
 *     settlement aimed at a card with no pending withdrawal does nothing at all.
 *   · It refuses an amount exceeding the pending row (`AMOUNT_EXCEEDS_EXPECTED`), so the
 *     amount cannot be inflated.
 *   · It refuses a `transaction_id` that does not match the one recorded at authorisation
 *     (`PROVIDER_TRANSACTION_MISMATCH`), so one withdrawal cannot be confirmed with another's
 *     settlement.
 *
 * On top of that, this simulator LOOKS UP the pending withdrawal and refuses if there is not
 * one, rather than letting a caller name a card and hope. So the payload it can send is
 * constrained by state a customer created, not by its arguments.
 *
 * What it still must not do is run in production — see the refusal below.
 */

import { isProduction } from "./env";
import * as cardWithdrawal from "./cards/withdrawal";

/** The events Swerv cannot trigger for us in sandbox, and which therefore need this. */
export type SimulatableSwervEvent =
  /** `card.transaction` / WITHDRAW / COMPLETED / DEBIT — the authoritative settlement. */
  | "withdraw_completed"
  /** `card.transaction` / WITHDRAW / FAILED — the branch that must refund the customer. */
  | "withdraw_failed"
  /** `card.charges` / CARD_DECLINE_FEE / BUSINESS_WALLET. */
  | "decline_fee"
  /** `card.transaction` with a declined status, feeding the protective freeze. */
  | "transaction_declined";

export interface SwervSimulationResult {
  /** The payload we sent, so it can be diffed against a genuine delivery later. */
  payload: Record<string, unknown>;
  /** The idempotency key this payload should derive, per Swerv's stated rule. */
  expectedIdempotencyBasis: string;
  /** HTTP status our own webhook endpoint answered with. */
  status: number;
  /** Parsed response body. */
  body: unknown;
}

export class SwervSimulationRefused extends Error {}

/**
 * Swerv's `card.transaction` shape, as their clarifications describe it.
 *
 * `type` is included because they named it as part of the authoritative confirmation —
 * `category: WITHDRAW`, `status: COMPLETED`, `type: DEBIT` — and our handler refuses to
 * confirm a settlement whose `type` is not DEBIT.
 */
function cardTransactionPayload(args: {
  cardId: string;
  transactionId: string;
  reference: string;
  amountWire: number;
  currency: string;
  category: string;
  status: string;
  type: string;
  merchant?: string;
  reason?: string;
  /**
   * Swerv's `charges` — the provider fee ON THE TRANSACTION ITSELF, in the smallest unit.
   *
   * This is the field that decides whether a declined transaction is BILLABLE, and therefore
   * whether the customer is charged PulsePay's failed-transaction fee. It is the ONLY route to
   * that decision that works today: the `card.charges` event cannot name the transaction it
   * charged for, so the correlation path stays dark until Swerv expose an originating id.
   *
   * Omitted rather than sent as 0 when there is no charge, because absent and zero mean
   * different things to `determineBillability` — absent leaves the failure UNKNOWN and
   * unbilled, which is the correct direction to be wrong in.
   */
  chargesWire?: number;
}): Record<string, unknown> {
  return {
    event: "card.transaction",
    data: {
      card_id: args.cardId,
      transaction_id: args.transactionId,
      reference: args.reference,
      amount: args.amountWire,
      currency: args.currency,
      category: args.category,
      status: args.status,
      type: args.type,
      ...(args.chargesWire !== undefined ? { charges: args.chargesWire } : {}),
      ...(args.merchant ? { merchant: { name: args.merchant } } : {}),
      ...(args.reason ? { reason: args.reason } : {}),
    },
  };
}

/**
 * Swerv's `card.charges` shape for a decline fee.
 *
 * `funding_source: BUSINESS_WALLET` is the value they named, and it is what tells us the fee
 * came out of our own USD wallet rather than the card.
 *
 * Deliberately carries NO source-transaction field. Swerv have stated there is not one yet, so
 * a simulator that invented one would exercise a branch that cannot fire in reality and would
 * hide the branch that can — the one that records the fee as an unattributable provider cost
 * and withholds the customer fee.
 */
function declineFeePayload(args: {
  cardId: string;
  reference: string;
  amountWire: number;
  currency: string;
}): Record<string, unknown> {
  return {
    event: "card.charges",
    data: {
      card_id: args.cardId,
      reference: args.reference,
      amount: args.amountWire,
      currency: args.currency,
      charge_type: "CARD_DECLINE_FEE",
      funding_source: "BUSINESS_WALLET",
      status: "COMPLETED",
    },
  };
}

/**
 * Post one of Swerv's card webhooks to this process's own endpoint.
 *
 * Throws `SwervSimulationRefused` rather than returning an error result when the environment
 * or state forbids it, so a caller cannot mistake a refusal for a delivery that merely failed.
 */
export async function simulateSwervCardWebhook(opts: {
  event: SimulatableSwervEvent;
  /** Swerv's card id. For a withdrawal event, the card must have a pending withdrawal. */
  cardId: string;
  /** Fee amount for `decline_fee`, in the card's major unit. Defaults to $0.50. */
  feeAmount?: number;
  /** Amount for `transaction_declined`, in the card's major unit. */
  amount?: number;
  /**
   * Provider fee on a declined transaction, in the card's major unit — Swerv's `charges`.
   *
   * The switch between the two branches that matter on a decline:
   *
   *   · omitted → the failure stays `UNKNOWN`, no customer fee, PulsePay absorbs the cost
   *   · `0.5`   → the failure is `BILLABLE`, and the customer is charged PulsePay's
   *               failed-transaction fee ($1.00 by default against Swerv's $0.50)
   *
   * Without this the simulator could only ever produce the unbilled branch, so the path that
   * actually takes money from a customer was the one path still untested.
   */
  providerCharge?: number;
  merchant?: string;
  currency?: string;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  port?: string | number;
}): Promise<SwervSimulationResult> {
  /*
   * Production is refused before anything else is read.
   *
   * Not because settling a withdrawal is beyond an administrator, but because this writes a
   * row into `card_webhook_events` that is indistinguishable from a real Swerv delivery. That
   * table is the evidence used to answer "did the issuer tell us, and when" during a dispute
   * or a reconciliation. A tool that can forge entries in it destroys the value of every
   * genuine entry — including the ones that would exonerate us.
   */
  if (isProduction) {
    throw new SwervSimulationRefused(
      "Swerv webhook simulation is refused in production. It would write a forged entry into " +
        "card_webhook_events, which is the evidence establishing what the issuer told us and " +
        "when. Settle or fail a withdrawal by hand through the admin card tools instead — " +
        "those act openly and leave an audit record saying so.",
    );
  }

  const secret = process.env.SWERV_WEBHOOK_SECRET;
  if (!secret) {
    /*
     * No secret means the real endpoint would reject us — it fails CLOSED, which is correct.
     * Said plainly rather than surfacing as a puzzling 401 from our own server.
     */
    throw new SwervSimulationRefused(
      "SWERV_WEBHOOK_SECRET is not configured, so the webhook endpoint cannot authenticate " +
        "this request. It fails closed by design. Note this is the secret issued when the " +
        "webhook was created, not the API secret key.",
    );
  }

  const cardId = String(opts.cardId ?? "").trim();
  if (!cardId) throw new SwervSimulationRefused("cardId is required.");

  const currency = (opts.currency ?? "USD").toUpperCase();
  /*
   * Amounts go on the wire in the SMALLEST unit, which is what Swerv confirmed for the
   * fund/withdraw/transaction amounts. Converted here rather than by the caller so a
   * simulated delivery cannot differ from a real one in the one dimension that is a 100x
   * error if it is wrong.
   */
  const toWire = (major: number) => Math.round(major * 100);

  let payload: Record<string, unknown>;
  let expectedIdempotencyBasis: string;

  if (opts.event === "withdraw_completed" || opts.event === "withdraw_failed") {
    /*
     * The pending withdrawal is looked up, not accepted as an argument.
     *
     * This is what makes the money event safe: the simulator can only describe a withdrawal a
     * real customer already authorised, at the amount already debited from the card, under the
     * transaction id recorded at authorisation. It cannot name its own.
     */
    const pending = await cardWithdrawal.pendingWithdrawalForCard(cardId);
    if (!pending) {
      throw new SwervSimulationRefused(
        `card ${cardId} has no pending withdrawal, so there is nothing for a WITHDRAW ` +
          `settlement to confirm. Start a withdrawal from the app first — this tool ` +
          `deliberately cannot invent one, because a settlement it invented would credit a ` +
          `customer for money that never moved.`,
      );
    }

    const transactionId = pending.providerTransactionId;
    if (!transactionId) {
      throw new SwervSimulationRefused(
        `pending withdrawal ${pending.id} on card ${cardId} has no recorded issuer ` +
          `transaction id, so a settlement cannot be correlated to it the way Swerv specifies ` +
          `(transaction_id must match the withdraw response's transaction.id). This is itself ` +
          `worth investigating rather than working around.`,
      );
    }

    const amountMajor = parseFloat(String(pending.amount));
    const completed = opts.event === "withdraw_completed";

    payload = cardTransactionPayload({
      cardId,
      transactionId,
      reference: pending.providerRef ?? `sim-ref-${pending.id}`,
      amountWire: toWire(amountMajor),
      currency,
      category: "WITHDRAW",
      // The exact triple Swerv named as authoritative.
      status: completed ? "COMPLETED" : "FAILED",
      type: "DEBIT",
      ...(completed ? {} : { reason: "Simulated issuer failure — funds not released." }),
    });
    expectedIdempotencyBasis = `card.transaction|${transactionId}|${completed ? "COMPLETED" : "FAILED"}`;
  } else if (opts.event === "decline_fee") {
    const fee = opts.feeAmount ?? 0.5;
    const reference = `sim-fee-${Date.now()}`;
    payload = declineFeePayload({
      cardId,
      reference,
      amountWire: toWire(fee),
      currency,
    });
    expectedIdempotencyBasis = `card.charges|${reference}|CARD_DECLINE_FEE|COMPLETED`;
  } else {
    const amount = opts.amount ?? 10;
    const transactionId = `sim-txn-${Date.now()}`;
    payload = cardTransactionPayload({
      cardId,
      transactionId,
      reference: `sim-ref-${Date.now()}`,
      amountWire: toWire(amount),
      currency,
      category: "PURCHASE",
      status: "DECLINED",
      type: "DEBIT",
      merchant: opts.merchant ?? "SIMULATED MERCHANT",
      reason: "Insufficient card balance",
      chargesWire:
        opts.providerCharge !== undefined && opts.providerCharge > 0
          ? toWire(opts.providerCharge)
          : undefined,
    });
    expectedIdempotencyBasis = `card.transaction|${transactionId}|DECLINED`;
  }

  const port = String(opts.port ?? process.env.PORT ?? 5000);
  /*
   * 127.0.0.1, not the public hostname. Loopback keeps the request inside this process rather
   * than looping out through the load balancer and back, which would depend on external DNS
   * and TLS to test our own handler. It also means `webhookIpAllowlist` sees a local address
   * rather than a spoofable forwarded one.
   */
  const url = `http://127.0.0.1:${port}/api/webhooks/swerv`;
  const doFetch = opts.fetchImpl ?? fetch;

  const res = await doFetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      // The same header a genuine delivery carries. Static, per Swerv — no HMAC, no timestamp.
      "x-swerv-secret": secret,
    },
    body: JSON.stringify(payload),
  });

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = { parseError: "response was not JSON" };
  }

  return { payload, expectedIdempotencyBasis, status: res.status, body };
}
