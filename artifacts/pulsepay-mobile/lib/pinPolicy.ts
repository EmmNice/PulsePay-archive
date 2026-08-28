/**
 * Advisory checks on a chosen PIN — re-exported from the shared policy package.
 *
 * ## Why this file is now three lines
 *
 * The rules used to live here, and the note that used to be here explained the
 * problem with that:
 *
 *   > Blocking would mean this client enforcing a rule neither the server nor the
 *   > web app has … If the rule is wanted, it belongs in the api-server where both
 *   > clients inherit it.
 *
 * So they moved to `@workspace/pin-policy`, which `api-server`, `pulsepay-web` and
 * this app all depend on. The server now advises with the same words on
 * `/api/user/pin/set` and `/api/cards/:cardId/pin/set`, and separately BLOCKS a card
 * PIN that equals the transaction PIN — a comparison only the server can make,
 * because it needs the stored hash.
 *
 * Kept as a re-export rather than deleted so the existing import path and its unit
 * tests continue to work, and so mobile code has one obvious local place to look.
 */
export {
  describePinWeakness,
  isWeakPin,
  CARD_PIN_MUST_DIFFER_MESSAGE,
} from '@workspace/pin-policy';
