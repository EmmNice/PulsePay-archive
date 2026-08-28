import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * The design system's typography roles, declared in index.css `@layer components`.
 *
 * ## Why tailwind-merge has to be told about these
 *
 * `cn()` runs every class list through tailwind-merge, which resolves conflicts by
 * keeping the LAST class in a group. It knows nothing about our custom classes, so
 * it guessed: `text-body-strong` looks like a `text-{colour}` utility, so it landed
 * in the same group as `text-primary-foreground` — and since the Button's size
 * variant (`text-body-strong`) is appended after its colour variant
 * (`text-primary-foreground`), the COLOUR was silently dropped.
 *
 * The effect was invisible for as long as the accident happened to look fine:
 * every primary button in the app rendered with the inherited `--foreground` ink
 * instead of white, which against the previous coral measured ~4.9:1 and read as a
 * deliberate choice. Against the deeper accessible fill it is 3.81:1 and fails, so
 * rebasing the brand is what surfaced it.
 *
 * Registering them as font-size classes puts them in the right conflict group:
 * `text-body-strong text-title` correctly collapses to the last one, and
 * `text-body-strong text-primary-foreground` correctly keeps BOTH.
 */
const TYPOGRAPHY_ROLES = [
  "display",
  "title",
  "heading",
  "subheading",
  "body",
  "body-strong",
  "label",
  "caption",
  "micro",
  "overline",
] as const;

const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      // Same group as Tailwind's own text-sm / text-lg etc.
      "font-size": [{ text: [...TYPOGRAPHY_ROLES] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
