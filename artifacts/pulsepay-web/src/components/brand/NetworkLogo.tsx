export type NetworkId = "MTN" | "Glo" | "Airtel" | "9mobile";

interface Props {
  network: string;
  className?: string;
}

export const NETWORK_COLORS: Record<NetworkId, { fg: string; bg: string }> = {
  MTN: { fg: "#FFC403", bg: "#FFF8DC" },
  Glo: { fg: "#00A651", bg: "#E6F7EE" },
  Airtel: { fg: "#E4002B", bg: "#FDE8EC" },
  "9mobile": { fg: "#FF6B00", bg: "#FFF0E6" },
};

function MtnMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} role="img" aria-label="MTN">
      <circle cx="24" cy="24" r="24" fill="#FFC403" />
      {}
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
      {}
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
