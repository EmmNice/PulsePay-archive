/**
 * Laying out a card number.
 *
 * Pure, and deliberately in `lib/` rather than inside `CardItem.tsx`: the component
 * imports React Native, `expo-linear-gradient` and `react-native-svg`, so anything
 * living there can only be tested by standing up a renderer. This is string work and
 * should be checkable on its own.
 */

/**
 * Split a PAN into four groups of four, or refuse.
 *
 * ## Why the groups are separate strings
 *
 * Rendering them as separate elements on a fixed-gap row — rather than one string
 * padded with spaces and letter-spacing — is what makes the number sit on a stable
 * grid. With a single string the glyph advance decides where each block lands, so
 * revealing the card shifts every group sideways as dots (all identical width)
 * become digits (not). On a card face that reads as the layout twitching.
 *
 * ## Why it returns null rather than doing its best
 *
 * Only a 16-character PAN groups as 4×4. A 15-digit Amex is 4-6-5, and a provider
 * mask of some other length has no canonical grouping at all. Forcing those into
 * four blocks would misrepresent the number's real shape — so they are handed back
 * ungrouped and rendered as-is, which is honest about what we know.
 */
export function panGroups(pan: string | null | undefined): string[] | null {
  const compact = String(pan ?? '').replace(/\s+/g, '');
  if (compact.length !== 16) return null;
  return [compact.slice(0, 4), compact.slice(4, 8), compact.slice(8, 12), compact.slice(12, 16)];
}
