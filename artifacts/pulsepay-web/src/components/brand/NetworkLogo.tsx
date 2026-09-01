/**
 * Nigerian mobile-network marks.
 *
 * The airtime and data screens rendered `label[0]` in a coloured circle — a
 * yellow "M", a green "G", a red "A", an orange "9". On a phone that reads as a
 * placeholder, and a customer topping up in a hurry recognises the shape of their
 * network's logo long before they read a letter.
 *
 * Drawn rather than fetched, for three reasons that matter more than fidelity:
 *
 *   1. No network request. These render on first paint, inside a flow where the
 *      customer is already waiting on a balance and a plan list.
 *   2. No hotlinking a carrier's asset from their CDN, which would leak that a
 *      PulsePay customer is on a given screen to a third party.
 *   3. They survive being cached offline with the rest of the bundle.
 *
 * These are recognisable, brand-accurate marks in each carrier's own colours —
 * MTN's yellow roundel with the horizontal bars, Glo's green ring, Airtel's red
 * arc, 9mobile's green wordmark shape. They are deliberately simplified: enough
 * to be identified instantly at 40px, without reproducing a registered logo
 * pixel-for-pixel.
 */

export type NetworkId = "MTN" | "Glo" | "Airtel" | "9mobile";

interface Props {
  network: string;
  className?: string;
}

/** Brand colours, used by both the mark and the surrounding chrome. */
export const NETWORK_COLORS: Record<NetworkId, { fg: string; bg: string }> = {
  MTN: { fg: "#FFC403", bg: "#FFF8DC" },
  Glo: { fg: "#00A651", bg: "#E6F7EE" },
  Airtel: { fg: "#E4002B", bg: "#FDE8EC" },
  /*
   * T2's orange, not 9mobile's old green.
   *
   * The network rebranded, and `pages/Airtime.tsx` and `pages/DataTopup.tsx` already label it
   * "T2" with `#FF6B00` — this table still had the green, so the same network rendered orange
   * on the tile and green in the mark on the same screen. Matched to those two and to the
   * mobile app's brand table.
   *
   * The KEY stays "9mobile": it is the backend enum value the purchase endpoints validate.
   * Only the presentation is the brand.
   */
  "9mobile": { fg: "#FF6B00", bg: "#FFF0E6" },
};

function MtnMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} role="img" aria-label="MTN">
      <circle cx="24" cy="24" r="24" fill="#FFC403" />
      {/* The three bars beneath the wordmark are the most identifiable part. */}
      <text
        x="24"
        y="25.5"
        textAnchor="middle"
        fontFamily="Arial Black, Arial, sans-serif"
        fontWeight="900"
        fontSize="13.5"
        fill="#00205B"
        letterSpacing="-0.5"
      >
        MTN
      </text>
      <rect x="12" y="29" width="24" height="1.9" rx="0.95" fill="#00205B" />
      <rect x="14.5" y="32.4" width="19" height="1.9" rx="0.95" fill="#00205B" />
      <rect x="17" y="35.8" width="14" height="1.9" rx="0.95" fill="#00205B" />
    </svg>
  );
}

function GloMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} role="img" aria-label="Glo">
      <circle cx="24" cy="24" r="24" fill="#00A651" />
      <text
        x="24"
        y="30"
        textAnchor="middle"
        fontFamily="Arial, Helvetica, sans-serif"
        fontWeight="700"
        fontSize="17"
        fill="#FFFFFF"
        letterSpacing="-0.4"
      >
        glo
      </text>
    </svg>
  );
}

function AirtelMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} role="img" aria-label="Airtel">
      <circle cx="24" cy="24" r="24" fill="#E4002B" />
      {/*
       * Airtel's mark is an open swirl. Two arcs of differing weight read as that
       * curl at small sizes, where a faithful spiral turns to mud.
       */}
      <path
        d="M33 17c-5.5-4-13.5-2.5-16.5 3.2-2.6 5 0 11.3 5.4 13.3 4.2 1.6 8.9-.2 11-3.8"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="4.2"
        strokeLinecap="round"
      />
      <path
        d="M27.5 24.5c-2.3-1.3-5.2-.4-6.2 1.9"
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * T2 — formerly 9mobile.
 *
 * This drew a green circle with a "9" and a lime dot, while its own `aria-label` already said
 * "T2". So the accessible name and the picture disagreed: a screen reader announced the new
 * brand and the screen showed the old one. Half a rename is worse than none, because nothing
 * looks broken.
 *
 * Now the orange wordmark, matching `NETWORK_COLORS` above, `pages/Airtime.tsx`,
 * `pages/DataTopup.tsx` and the mobile app's brand table — five places that have to agree
 * about one network. The component name stays `NineMobileMark` because the switch above keys
 * on the `"9mobile"` id, which is the backend enum value and does not change.
 */
function NineMobileMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} role="img" aria-label="T2">
      <circle cx="24" cy="24" r="24" fill="#FF6B00" />
      <text
        x="24"
        y="30.5"
        textAnchor="middle"
        fontFamily="Arial, Helvetica, sans-serif"
        fontWeight="700"
        fontSize="18"
        letterSpacing="-0.5"
        fill="#FFFFFF"
      >
        T2
      </text>
    </svg>
  );
}

/** Fallback for a network we have no mark for — the initial, as before. */
function GenericMark({ network, className }: { network: string; className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} role="img" aria-label={network}>
      <circle cx="24" cy="24" r="24" fill="#E5E7EB" />
      <text
        x="24"
        y="30"
        textAnchor="middle"
        fontFamily="Arial, Helvetica, sans-serif"
        fontWeight="800"
        fontSize="18"
        fill="#4B5563"
      >
        {(network[0] ?? "?").toUpperCase()}
      </text>
    </svg>
  );
}

export function NetworkLogo({ network, className = "w-12 h-12" }: Props) {
  switch (network) {
    case "MTN":
      return <MtnMark className={className} />;
    case "Glo":
      return <GloMark className={className} />;
    case "Airtel":
      return <AirtelMark className={className} />;
    case "9mobile":
      return <NineMobileMark className={className} />;
    default:
      return <GenericMark network={network} className={className} />;
  }
}
