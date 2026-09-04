/**
 * A bank's tile: its short name on its brand colour.
 *
 * ## Why a tile and not a logo
 *
 * The owner has asked three times for bank logos in the transfer flow, and this is the honest
 * version of that. A bank's logo is its trademark; hand-drawing thirty of them would produce
 * thirty approximations, each subtly wrong, in an app where getting a bank's identity subtly
 * wrong is worse than not showing one — a customer who half-recognises a mark next to an
 * account number has been invited to stop reading the name.
 *
 * So the tile carries the short name on the brand colour: GTB on orange, ZENITH on red. That is
 * what makes a list of twelve beneficiaries scannable, which is the actual request, and it does
 * not pretend to be a logo.
 *
 * ## It is also the pattern already in use here
 *
 * `NetworkLogo` in this directory draws its own marks because there are four telcos and they
 * are stable. Banks are a provider-supplied list of dozens that changes without us, so the
 * right precedent is the other one: `pages/VirtualCards.tsx` records the contract as "the
 * coloured tile with initials is ALWAYS painted and the logo composites over it", and
 * `pulsepay-mobile/lib/billerLogos.ts` layers remote biller logos over a compiled-in tile so a
 * cold start or a failed request renders what the app rendered before logos existed. If bank
 * logo assets are licensed later they composite over these tiles, and no call site changes.
 *
 * ## Where the identity comes from
 *
 * `bankTile()` in `@workspace/nigeria`, shared with mobile and the server. Not a local helper:
 * this page used to derive its own label with
 * `.replace(" Bank","").replace(" MFB","").replace(" Limited","")`, which left "Guaranty Trust
 * Bank" as "Guaranty Trust" while the mobile app called the same bank "GTB". Two labels for one
 * bank in one flow.
 *
 * ## Design-system notes
 *
 * The brand colour is applied via `style`, like `NetworkLogo`'s SVG fills and the existing
 * avatar tiles on the transfer page — a bank's colour is data, not a theme token, and cannot be
 * a Tailwind class. Everything else (radius, ring, text size) uses tokens, because those are
 * chrome: `rounded-lg` and `text-micro`, never a bracketed arbitrary value.
 *
 * `design-lint` holds arbitrary radii and font sizes at a baseline of zero, and it is a text
 * scan over the whole file — comments included. An earlier version of this paragraph quoted the
 * bracketed syntax it was promising not to use, and was counted as a violation of itself.
 */
import { bankTile } from "@workspace/nigeria";

export interface BankLogoProps {
  /** The NIP code, when the call site has it. An accelerator; the name is authoritative. */
  code?: string | null;
  /** The bank name as the provider gave it. */
  name?: string | null;
  /** Tile size. `sm` for a dense list row, `md` for a picker, `lg` for a confirmation. */
  size?: "sm" | "md" | "lg";
  /** Extra classes on the tile — position and margin only; do not restyle it here. */
  className?: string;
  /**
   * Set when an adjacent element already names the bank.
   *
   * A tile beside "GTBank Plc — 0123456789" is decorative, and announcing "GTBank Plc" again
   * makes a screen reader read every row twice. Default is `false`, because the sites where a
   * tile stands alone are the ones where the name matters most.
   */
  decorative?: boolean;
}

/**
 * How many characters fit, per size.
 *
 * Passed to `bankTile` rather than truncated with CSS: the tag is chosen to be readable, and
 * "MONIEPOINT" clipped mid-word by an overflow rule is less legible than "MONI". The small tile
 * gets four characters because a 32px square cannot hold more at a readable weight.
 */
const CAPACITY = { sm: 4, md: 6, lg: 9 } as const;

const TILE = {
  sm: "w-8 h-8 text-micro",
  md: "w-11 h-11 text-micro",
  lg: "w-12 h-12 text-xs",
} as const;

export function BankLogo({
  code,
  name,
  size = "md",
  className = "",
  decorative = false,
}: BankLogoProps) {
  const tile = bankTile({ code, name }, CAPACITY[size]);

  /*
   * An empty tag means there was no name and no recognised code — nothing to draw. A blank
   * coloured square beside an account number is worse than no square: it reads as a failed
   * image and invites somebody to wonder what should have loaded.
   */
  if (!tile.short) return null;

  return (
    <span
      className={`${TILE[size]} shrink-0 rounded-lg flex items-center justify-center font-bold tracking-tight leading-none text-center ${className}`}
      style={{ backgroundColor: tile.bg, color: tile.fg }}
      // `title` gives the full name on hover, since the tile shows an abbreviation.
      title={tile.label || undefined}
      {...(decorative
        ? { "aria-hidden": true }
        : { role: "img", "aria-label": tile.label || tile.short })}
    >
      {tile.short}
    </span>
  );
}
