/**
 * Class composition, and the variant helper the primitives use.
 *
 * `clsx` handles conditional class names. `variantClass` is the small piece on top: it maps
 * a component's props onto BEM-ish modifier classes (`pp-btn pp-btn--primary pp-btn--sm`)
 * so the stylesheet stays a plain, greppable, auditable CSS file rather than a pile of
 * generated utility strings.
 *
 * Why that matters here: this is a financial product whose CSS a reviewer may need to read
 * years from now to answer "why did this amount render red". A named modifier answers that;
 * forty utility classes do not.
 */
import clsx, { type ClassValue } from "clsx";

export const cx = (...inputs: ClassValue[]): string => clsx(inputs);

/**
 * Build `base` plus one modifier per truthy, non-default variant.
 *
 * A variant whose value is `undefined`, `null`, `false` or `"default"` contributes nothing,
 * so the base class alone represents the default appearance and a default variant does not
 * need a redundant modifier rule in the stylesheet.
 */
export function variantClass(
  base: string,
  variants: Readonly<Record<string, string | number | boolean | null | undefined>>,
  extra?: ClassValue,
): string {
  const modifiers: string[] = [];
  for (const [key, value] of Object.entries(variants)) {
    if (value === undefined || value === null || value === false || value === "default") continue;
    // A boolean variant is a flag: `loading: true` → `pp-btn--loading`, not `--true`.
    modifiers.push(value === true ? `${base}--${key}` : `${base}--${String(value)}`);
  }
  return cx(base, modifiers, extra);
}
