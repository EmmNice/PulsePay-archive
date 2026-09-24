import { suppressAddress } from "./suppression.js";
import { recordEmailEvent, sendByProviderMessageId } from "./campaigns.js";
import type { NormalizedDeliveryEvent } from "./types.js";

export interface DeliveryEventOutcome {
  processed: number;
  recorded: number;
  suppressed: number;
  unattributed: number;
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

    if (event.type === "complaint") {
      const { suppressed } = await suppressAddress(event.email, "complaint", event.detail);
      if (suppressed) outcome.suppressed += 1;
    } else if (event.type === "bounce") {
      if (event.bounceIsPermanent) {
        const { suppressed } = await suppressAddress(event.email, "bounce", event.detail);
        if (suppressed) outcome.suppressed += 1;
      } else {
        outcome.transientBounces += 1;
      }
    }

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
