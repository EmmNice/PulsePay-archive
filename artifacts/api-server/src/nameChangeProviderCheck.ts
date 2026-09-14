/**
 * Does 9PSB already hold the name we are about to approve?
 *
 * ── Why this check exists ────────────────────────────────────────────────────────
 *
 * A name change at PulsePay is not something we can perform. 9PSB's WaaS surface opens
 * wallets and enquires on them; it has no rename call, no customer-update call, and no
 * name-amendment call. The name a payer sees when they enquire on the account before
 * sending money is composed by 9PSB at `open_wallet` and frozen there.
 *
 * So the real process is manual and lives outside this system: the customer submits their
 * ID and a signed authorisation letter, we email both to 9PSB, 9PSB amend the name on
 * their side, and they tell us when it is done. Only then does an operator approve the
 * request here.
 *
 * That makes an approval a claim about the outside world — "9PSB have already renamed this
 * wallet" — and claims about the outside world can be wrong. An operator can approve the
 * queue on a Friday having emailed 9PSB on the Thursday and not yet heard back. If we
 * simply believe them, `users` moves to the new name while the bank of record keeps the
 * old one, and nothing in the system ever notices.
 *
 * That is not hypothetical. It is exactly what happened to wallet 1100090640: approved on
 * 7 September, `users` says one name, 9PSB's `wallet_enquiry` still answers with the name
 * the customer was trying to get away from, and every payer enquiring on that account has
 * been shown the old name ever since.
 *
 * `wallet_enquiry` returns the name 9PSB currently hold. The claim is therefore checkable,
 * and a checkable claim should never be taken on trust in a compliance path.
 *
 * ── Why the comparison cannot be a string equality ───────────────────────────────
 *
 * 9PSB do not store the name we send. They compose their own from the parts, and the
 * result differs from our rendering in three ways at once:
 *
 *     ours (users):  first "Godson",  last "Chukwuemeka"
 *     9PSB:          "PULSEPAY/CHUKWUEMEKA GODSON"
 *
 * A brand prefix we never sent, surname first, and upper case. On top of that our own
 * provisioning fallback wrote strings like `PP / Base Fan` into the same column, so the
 * value being compared may carry either prefix. Comparing raw strings would reject every
 * correctly-renamed wallet, and an operator who is told "no" when the answer is "yes"
 * learns to reach for the override — which would defeat the gate entirely.
 *
 * So the comparison is on the SET of name tokens, after normalising case, accents,
 * punctuation and the brand prefix away. Word order carries no meaning here precisely
 * because the two sides disagree about it by design.
 *
 * ── Why it is deliberately strict about extra tokens ─────────────────────────────
 *
 * The one thing this must never do is pass a wallet that still holds the old name. So the
 * rule is not "the new name appears somewhere in theirs" — under that rule a 9PSB record
 * reading "BASE FAN CHUKWUEMEKA GODSON" would pass while still showing a payer the old
 * name first. Every token 9PSB hold must belong to the name we are approving.
 *
 * The cost is false negatives: a wallet where 9PSB kept a middle name we are not
 * approving, or spelled a hyphenated name differently, is refused even though a human can
 * see it is right. That is the correct direction to be wrong in. A false negative costs an
 * operator one audited override; a false positive puts a name at the bank of record that
 * nobody ever reconciles, and the only people who find out are the payers.
 */

import type { NameTriple } from "./nameChangeSchedule";

/**
 * Prefixes 9PSB and our own provisioning put in front of the human name.
 *
 * Stripped only in leading position, never mid-name. A token list applied anywhere would
 * quietly delete part of the name of a customer whose surname happens to collide with one
 * of these, and a name check that edits the name it is checking is worse than no check.
 */
const BRAND_TOKENS = new Set(["PULSEPAY", "PP"]);

/**
 * The comparable form of a name: upper case, unaccented, unpunctuated tokens.
 *
 * `/` is a separator because that is how 9PSB join the brand to the name
 * (`PULSEPAY/OKEKE ADA`). Apostrophes, full stops and hyphens are REMOVED rather than
 * split on, so `O'Brien` and `OBRIEN` are the same token — the two sides frequently
 * disagree about punctuation and never disagree about letters.
 */
export function nameTokens(value: string | null | undefined): string[] {
  const flattened = (value ?? "")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toUpperCase()
    .replace(/['’.\-]/g, "")
    .replace(/[^\p{L}\s/]+/gu, " ")
    .split(/[\s/]+/)
    .filter(Boolean);

  // Leading brand tokens only. `PULSEPAY/OKEKE ADA` → ["OKEKE", "ADA"].
  let start = 0;
  while (start < flattened.length && BRAND_TOKENS.has(flattened[start])) start += 1;
  return flattened.slice(start);
}

/** Every token that makes up an intended name, first + middle + last. */
function intendedTokens(name: NameTriple): string[] {
  return [name.firstName, name.middleName, name.lastName].flatMap((part) => nameTokens(part));
}

/**
 * How 9PSB will render this name once they have amended it: surname first, upper case.
 *
 * Not used for the comparison — it is shown to the operator and quoted in the email to
 * 9PSB, so that "what we are asking for" and "what to look for afterwards" are the same
 * string rather than two renderings an operator has to mentally reconcile.
 */
export function expectedProviderName(name: NameTriple): string {
  return nameTokens([name.lastName, name.firstName, name.middleName].filter(Boolean).join(" ")).join(
    " ",
  );
}

export type ProviderNameCheck =
  | { ok: true; heldName: string; expected: string }
  | {
      ok: false;
      /**
       * `NO_PROVIDER_NAME` — 9PSB returned no name at all, so nothing can be confirmed.
       * `NOT_RENAMED`      — they hold a token that is not part of the name being approved.
       * `INCOMPLETE`       — everything they hold belongs to the new name, but a part of it
       *                      is missing, so the wallet is only half amended.
       */
      code: "NO_PROVIDER_NAME" | "NOT_RENAMED" | "INCOMPLETE";
      heldName: string;
      expected: string;
    };

/**
 * The gate. `ok` means 9PSB have done the rename and it is safe to approve.
 *
 * @param heldName  Exactly what `wallet_enquiry` returned in `data.name`.
 * @param intended  The complete name the approval would write.
 */
export function checkProviderHoldsName(
  heldName: string | null | undefined,
  intended: NameTriple,
): ProviderNameCheck {
  const expected = expectedProviderName(intended);
  const held = (heldName ?? "").trim();
  const heldTokens = nameTokens(held);

  /*
   * No name from the provider is not a pass and not a rename failure — it is an absence of
   * evidence. Treated as its own outcome so the operator is told "we could not read the
   * name 9PSB hold" rather than "9PSB have not renamed it", which would send them chasing
   * 9PSB about something that may already be done.
   */
  if (heldTokens.length === 0) {
    return { ok: false, code: "NO_PROVIDER_NAME", heldName: held, expected };
  }

  const wanted = new Set(intendedTokens(intended));

  // A token they hold that is not part of the new name: the old name, or somebody else's.
  for (const token of heldTokens) {
    if (!wanted.has(token)) {
      return { ok: false, code: "NOT_RENAMED", heldName: held, expected };
    }
  }

  /*
   * The first and last name must BOTH be present. Middle names are not required: 9PSB
   * routinely drop them, and refusing on a missing middle name would make the common case
   * the overridden case.
   */
  const required = [...nameTokens(intended.firstName), ...nameTokens(intended.lastName)];
  const holds = new Set(heldTokens);
  for (const token of required) {
    if (!holds.has(token)) {
      return { ok: false, code: "INCOMPLETE", heldName: held, expected };
    }
  }

  return { ok: true, heldName: held, expected };
}

/** The sentence an operator is shown when the gate refuses. */
export function describeProviderNameCheck(check: ProviderNameCheck): string {
  if (check.ok) return `9PSB hold "${check.heldName}".`;
  switch (check.code) {
    case "NO_PROVIDER_NAME":
      return "The bank did not return a name for this wallet, so the amendment cannot be confirmed. Try again, and approve once the name can be read.";
    case "INCOMPLETE":
      return `The bank holds "${check.heldName}", which is only part of the new name. Expected "${check.expected}". Ask them to complete the amendment before approving.`;
    case "NOT_RENAMED":
    default:
      return `The bank still holds "${check.heldName}". Expected "${check.expected}". Send the ID and signed authorisation letter to the bank, and approve once they confirm the amendment.`;
  }
}
