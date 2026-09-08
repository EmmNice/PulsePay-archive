/**
 * Merge tags — `{{first_name}}` and friends.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Substituted at DELIVERY time, not at fan-out
 *
 * The campaign stores the TEMPLATE and the worker substitutes per recipient. Two reasons, and the
 * second is the one that matters:
 *
 *  1. A paced fan-out can take over an hour. If a customer corrects the spelling of their name in
 *     that window, rendering at fan-out would mail them the old spelling — which is precisely the
 *     kind of small wrongness that makes a personalised email feel worse than an impersonal one.
 *  2. The archive stays readable as what the operator WROTE. `email_campaigns.body` holding
 *     "Hi {{first_name}}," is the message; holding "Hi Ada," would be one recipient's copy of it,
 *     and there would be no record of the actual template.
 *
 * ## Why `{{first_name}}` falls back to "there"
 *
 * `users.first_name` is nullable. Substituting an empty string produces "Hi ," — which reads as a
 * bug to the recipient and is the single most visible way a mail merge fails. "there" is the
 * conventional fallback and keeps the greeting grammatical: "Hi there,".
 *
 * The fallback is per-TAG rather than global: an empty `{{last_name}}` becomes nothing at all,
 * because "Ada There" would be worse than "Ada". Only the tag that appears in a greeting needs a
 * word.
 *
 * ## Why this is a whitelist and not a template engine
 *
 * Only these three tags resolve. An operator types the body, so anything that evaluated expressions
 * would be a template-injection surface reachable from an admin form — and the value of a real
 * template language here is nil. An UNKNOWN tag is left alone rather than blanked, so a typo like
 * `{{firstname}}` is visible in the preview instead of silently vanishing.
 */

/** The tags an operator may use. Exported so the composer can render the chips from one source. */
export const MERGE_TAGS = ["first_name", "last_name", "email"] as const;
export type MergeTag = (typeof MERGE_TAGS)[number];

/** What a recipient's details look like to this module. */
export interface MergeTagValues {
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
}

/**
 * The fallback for a tag whose value is missing.
 *
 * Only `first_name` has one, for the greeting reason in the header. The others resolve to an empty
 * string, which is the correct rendering of "this person has no last name".
 */
export const MERGE_TAG_FALLBACKS: Record<MergeTag, string> = {
  first_name: "there",
  last_name: "",
  email: "",
};

/**
 * Substitute the known tags in a piece of PLAIN TEXT.
 *
 * Deliberately operates on the text before it becomes HTML. Running it afterwards would insert a
 * customer's name into markup without escaping — and a name containing `<` would then break the
 * email or inject markup into it. The pipeline is: substitute, then escape, then wrap. See
 * `renderCampaignFor`.
 *
 * The pattern tolerates internal whitespace (`{{ first_name }}`) because an operator will type it,
 * and refusing to resolve that would look like the feature not working.
 */
export function applyMergeTags(text: string, values: MergeTagValues): string {
  return String(text ?? "").replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (whole, rawTag: string) => {
    const tag = rawTag.toLowerCase() as MergeTag;
    if (!(MERGE_TAGS as readonly string[]).includes(tag)) {
      /*
       * Left verbatim. Blanking an unrecognised tag would make a typo invisible in the preview and
       * then ship as a gap in the sentence; leaving it makes the mistake obvious before sending.
       */
      return whole;
    }

    const raw =
      tag === "first_name"
        ? values.firstName
        : tag === "last_name"
          ? values.lastName
          : values.email;

    const value = String(raw ?? "").trim();
    return value.length > 0 ? value : MERGE_TAG_FALLBACKS[tag];
  });
}

/** Does this text use any merge tag? Used to decide whether the preview needs sample values. */
export function usesMergeTags(text: string): boolean {
  return /\{\{\s*[a-z_]+\s*\}\}/i.test(String(text ?? ""));
}

/**
 * Sample values for the composer's preview.
 *
 * A preview has no recipient, so it needs something to show. These are obviously-fake placeholders
 * rather than a real customer pulled from the database: previewing must not disclose a customer's
 * name and address to whoever is composing, and a plausible-looking real name would make an operator
 * think the preview was addressed to that person.
 */
export const PREVIEW_MERGE_VALUES: MergeTagValues = {
  firstName: "Ada",
  lastName: "Okoro",
  email: "ada@example.com",
};
