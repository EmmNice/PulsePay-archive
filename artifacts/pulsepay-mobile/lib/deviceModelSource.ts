/**
 * Working out what to call this handset, from what React Native already knows.
 *
 * ## Why this needs no new native module
 *
 * The obvious way to get a device model is `expo-device`. That is a native module, it is
 * not in the shipped v22 binary, and referencing one that is not in `MODULES_IN_BINARY` is
 * the mistake that cost this project a day and reverted the owner's phone to a months-old
 * bundle — see the docblock in lib/nativeBinaryContract.ts.
 *
 * It is also unnecessary on Android. `Platform.constants` on Android is
 * `PlatformConstantsAndroid`, which already carries `Model`, `Brand` and `Manufacturer` —
 * it comes from `react-native` itself, which is obviously in the binary. So the whole
 * feature ships over the air on the binary customers already have.
 *
 * iOS is genuinely different: `PlatformConstantsIOS` has `systemName`, `osVersion` and
 * `interfaceIdiom` and no model at all. So iOS returns null here and keeps its
 * server-derived platform label until either a build adds `expo-device` or somebody
 * decides `interfaceIdiom` ("iPhone" / "iPad") is worth having on its own. No iOS binary
 * has ever been built, so nothing is being withheld from anyone today.
 *
 * The picking logic is pure and takes the constants as an argument, so it is testable —
 * this module is imported by lib/api.ts, which imports react-native and therefore cannot
 * be loaded under this project's Vitest.
 */

/** The shape we care about. A partial, because `Platform.constants` is platform-dependent. */
export interface PlatformConstantsLike {
  Model?: unknown;
  Brand?: unknown;
  Manufacturer?: unknown;
  interfaceIdiom?: unknown;
}

/** Title-case a lowercase vendor string. Android reports "google", "samsung", "xiaomi". */
function titleCase(value: string): string {
  return value.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/**
 * The most recognisable name for this device, or null if the platform cannot say.
 *
 * ## Why the brand is prepended, unless it would repeat itself
 *
 * Samsung reports `Model: "SM-A546E"`, which a customer looking at a list of their own
 * devices will not recognise at all. Prefixing the brand gives "Samsung SM-A546E", which
 * at least identifies the phone in the room. Tecno reports "TECNO KJ5" and itel reports
 * "itel A665L" — already branded, so prefixing would stutter.
 *
 * So the rule is: prepend the brand unless the model already starts with it.
 *
 * That yields "Google Pixel 8 Pro" rather than "Pixel 8 Pro", which is one redundant word
 * — and it is deliberately not optimised away. Doing so requires deciding whether a model
 * string "looks like a marketing name" or "looks like a part number", and that judgement
 * then has to be correct for every vendor selling phones in Nigeria, including the ones
 * nobody has thought of. The simple rule can only ever add a word the customer already
 * knows; it can never change or invent a model, and its output is predictable from its
 * inputs. A test pins this choice so it is not quietly "improved" later.
 *
 * Returns the RAW candidate. Sanitising is the caller's job and the server's, so the rule
 * lives in one place (`sanitiseDeviceModel`) rather than being partly applied here.
 */
export function pickDeviceModel(
  os: string,
  constants: PlatformConstantsLike | null | undefined,
): string | null {
  if (os !== "android") {
    /*
     * iOS and web deliberately report nothing rather than guessing.
     *
     * "iPhone" from `interfaceIdiom` would be true of every iPhone ever made, so it adds
     * no way to tell two of them apart — which is the entire problem this solves. A label
     * that looks specific and is not is worse than the honest platform label, because it
     * invites the customer to trust a distinction that does not exist.
     */
    return null;
  }

  const model = typeof constants?.Model === "string" ? constants.Model.trim() : "";
  if (!model) return null;

  const brandRaw =
    typeof constants?.Brand === "string" && constants.Brand.trim()
      ? constants.Brand.trim()
      : typeof constants?.Manufacturer === "string"
        ? constants.Manufacturer.trim()
        : "";
  if (!brandRaw) return model;

  const brand = titleCase(brandRaw);
  const alreadyNamed = model.toLowerCase().startsWith(brandRaw.toLowerCase());
  return alreadyNamed ? model : `${brand} ${model}`;
}
