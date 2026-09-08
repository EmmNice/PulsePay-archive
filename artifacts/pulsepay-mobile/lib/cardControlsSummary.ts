/**
 * What the PIN is about to authorise, in the customer's words.
 *
 * ## Why this is a module and not a template string
 *
 * `PinStepUp`'s contract is that `summary` states the concrete action — that is the whole
 * reason the component exists rather than a bare keypad, and it is what makes a PIN prompt
 * something a customer can refuse. "Confirm with your transaction PIN" over "Update card
 * controls" tells them nothing: they cannot tell whether they are about to raise a limit or
 * lower one, and a prompt you cannot evaluate is a prompt you learn to approve reflexively.
 *
 * Card controls are the first PIN-gated action here where the summary cannot be written at
 * the call site, because the change is a partial patch: any one of three fields, in either
 * direction. So the sentence has to be derived, which makes it logic, and logic that decides
 * what a security prompt SAYS is worth testing directly.
 *
 * ## Direction is named, not just the field
 *
 * "Allow online payments" and "Block online payments" are different decisions and the
 * customer must be able to tell which one their PIN is for. Both need the PIN — see the
 * route — but only one of them increases what can be spent, and hiding that behind "change
 * online payments" would waste the prompt.
 */

export interface CardControlsPatch {
  onlinePaymentsEnabled?: unknown;
  contactlessEnabled?: unknown;
  /** Naira/dollar ceiling per transaction. `null` means "no limit". */
  spendingLimitUsd?: unknown;
}

/** A single change, phrased as an instruction the customer would recognise. */
function phrase(key: string, value: unknown): string | null {
  if (key === 'onlinePaymentsEnabled') {
    if (value === true) return 'Allow online payments';
    if (value === false) return 'Block online payments';
    return null;
  }
  if (key === 'contactlessEnabled') {
    if (value === true) return 'Allow contactless payments';
    if (value === false) return 'Block contactless payments';
    return null;
  }
  if (key === 'spendingLimitUsd') {
    /*
     * `null` is a real value here and means "remove the ceiling" — the most
     * exposure-increasing change on the screen, so it is named as what it does rather than
     * as an absence.
     */
    if (value === null) return 'Remove the per-transaction limit';
    const amount = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(amount)) return null;
    return `Set the per-transaction limit to ${amount.toLocaleString('en-NG')}`;
  }
  return null;
}

/**
 * The summary for a controls change.
 *
 * `last4` is included because a customer may hold several cards and the settings screen is
 * reachable from any of them; a prompt that does not say WHICH card is one they cannot check.
 */
export function describeControlChange(
  patch: CardControlsPatch | null | undefined,
  last4: string,
): string {
  const parts = Object.entries(patch ?? {})
    .map(([key, value]) => phrase(key, value))
    .filter((p): p is string => p !== null);

  const card = `your card ending ${last4}`;

  /*
   * A patch with nothing recognisable in it still returns a usable sentence rather than an
   * empty one. It should not happen — the screen only sends the three known fields — but a
   * PIN prompt with a blank summary is the one outcome that must not be possible, because it
   * is indistinguishable from a phishing prompt.
   */
  if (parts.length === 0) return `Update the spending controls on ${card}.`;
  if (parts.length === 1) return `${parts[0]} on ${card}.`;

  // Oxford-comma-free list, so two changes read as a sentence rather than a log line.
  const last = parts[parts.length - 1]!;
  return `${parts.slice(0, -1).join(', ')} and ${last.charAt(0).toLowerCase()}${last.slice(1)} on ${card}.`;
}
