/**
 * What PulsePay does with a delivery event.
 * ─────────────────────────────────────────────────────────────────────────────
 * Provider-agnostic: it consumes `NormalizedDeliveryEvent`, so nothing here knows whether the event
 * arrived from Resend's Svix webhook or SES's SNS topic. Both adapters normalise into the same shape
 * and this is the only place the CONSEQUENCES are decided.
 *
 * ## The consequences, and which are automatic
 *
 *   delivered    recorded against the send. Nothing else.
 *   open/click   recorded. Nothing else.
 *   complaint    recorded AND suppresses the address. A spam complaint is a statement about all mail
 *                from us, so there is no category for which continuing is defensible.
 *   bounce       recorded, and suppresses ONLY when the provider says the bounce is PERMANENT.
 *
 * ## Why a transient bounce must not suppress
 *
 * This is the judgement call in the file. Suppression is effectively permanent from the customer's
 * side — they simply stop receiving mail, including password resets, and nothing tells them why. A
 * transient bounce is a full mailbox or a greylisting: conditions that clear themselves within hours.
 * Suppressing on one would lock a customer out of their own account because their inbox was briefly
 * full, and the only way back is an operator noticing and un-suppressing by hand.
 *
 * So a transient bounce is RECORDED and not acted on. The record is what makes a repeatedly-bouncing
 * address visible on the Subscribers screen, where a human can suppress it deliberately.
 *
 * ## Why an event for an unknown message is still recorded as a suppression
 *
 * An event may name an address we cannot tie to an `email_sends` row — mail sent before this module
 * existed, or a transactional email that never had one. The EVENT row needs a send to hang off, so it
 * is skipped; but the SUPPRESSION does not, and it is the part that matters. Dropping the suppression
 * because the event could not be filed would mean a hard-bouncing address keeps being mailed forever.
 */
import { suppressAddress } from "./suppression.js";
import { recordEmailEvent, sendByProviderMessageId } from "./campaigns.js";
import type { NormalizedDeliveryEvent } from "./types.js";

export interface DeliveryEventOutcome {
  processed: number;
  /** Events recorded against an `email_sends` row. */
  recorded: number;
  /** Addresses newly suppressed by this batch. */
  suppressed: number;
  /** Events whose message could not be tied to a send row. */
  unattributed: number;
  /** Bounces that were transient, so deliberately did NOT suppress. */
  transientBounces: number;
}

export async function handleDeliveryEvents(
  events: NormalizedDeliveryEvent[],
): Promise<DeliveryEventOutcome> {
  const outcome: DeliveryEventOutcome = {
    processed: 0,
    recorded: 0,
    suppressed: 0,
    unattributed: 0,
    transientBounces: 0,
  };

  for (const event of events) {
    outcome.processed += 1;

    /*
     * ── Suppression first, and independently of attribution ──────────────────
     *
     * Done before the event is filed, so a hard bounce still suppresses even when the message cannot be
     * matched to a send row. The suppression is the part that protects the sending domain; the event
     * row is bookkeeping.
     */
    if (event.type === "complaint") {
      const { suppressed } = await suppressAddress(event.email, "complaint", event.detail);
      if (suppressed) outcome.suppressed += 1;
    } else if (event.type === "bounce") {
      if (event.bounceIsPermanent) {
        const { suppressed } = await suppressAddress(event.email, "bounce", event.detail);
        if (suppressed) outcome.suppressed += 1;
      } else {
        /*
         * Counted, not suppressed. See the file header: a transient bounce clears itself, and
         * suppressing on one would stop a customer's security mail over a full inbox.
         */
        outcome.transientBounces += 1;
      }
    }

    // ── Then file the event against its send, when there is one ──────────────
    if (!event.providerMessageId) {
      outcome.unattributed += 1;
      continue;
    }

    const send = await sendByProviderMessageId(event.providerMessageId);
    if (!send) {
      outcome.unattributed += 1;
      continue;
    }

    const { recorded } = await recordEmailEvent({
      sendId: send.id,
      eventType: event.type,
      detail: event.detail,
      providerEventId: event.providerEventId,
    });
    if (recorded) outcome.recorded += 1;
  }

  return outcome;
}
