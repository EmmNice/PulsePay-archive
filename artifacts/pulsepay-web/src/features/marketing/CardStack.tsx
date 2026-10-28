import { PulsePayMark } from "@/components/brand/PulsePayMark";

/**
 * The PulsePay card faces exactly as the mobile app draws them (components/CardItem.tsx there):
 * the naira card on Verve, and the dollar card on Mastercard or Visa. The gradient stops below
 * are the app's own, so the landing page shows the cards a customer actually gets.
 */
type Network = "VERVE" | "MASTERCARD" | "VISA";

const FACES: Record<Network, { stops: string[]; at: number[]; chip: "gold" | "silver"; currency: "NGN" | "USD"; last4: string; label: string }> = {
  VERVE: { stops: ["#1A1C1F", "#121417", "#0A0B0D", "#15171A", "#2A2E34"], at: [0, 28, 56, 80, 100], chip: "silver", currency: "NGN", last4: "4821", label: "Naira card on Verve" },
  MASTERCARD: { stops: ["#D86552", "#CE5340", "#C34430", "#B03D2A", "#9F3724"], at: [0, 28, 56, 80, 100], chip: "gold", currency: "USD", last4: "7310", label: "Dollar card on Mastercard" },
  VISA: { stops: ["#8E2836", "#6B1A26", "#4A1019", "#A83218", "#FF5F00"], at: [0, 34, 62, 88, 100], chip: "gold", currency: "USD", last4: "2094", label: "Dollar card on Visa" },
};

/** Card-face micro type: the card is an illustration drawn at a fixed ratio, so its labels scale with it. */
const MICRO = { fontSize: "2.6cqw" } as const;
const SUB = { fontSize: "2.8cqw" } as const;
const BRAND = { fontSize: "4cqw" } as const;
const VALUE = { fontSize: "3.8cqw" } as const;
const PAN = { fontSize: "5.4cqw", textShadow: "0 1px 4px rgba(0,0,0,0.55)" } as const;

const CHIP = {
  gold: "linear-gradient(135deg,#f0d78a 0%,#d9b654 22%,#c8970a 42%,#f5e47a 58%,#b8860b 78%,#e8c84a 100%)",
  silver: "linear-gradient(135deg,#fafafa 0%,#dcdcdc 22%,#b8b8b8 42%,#f0f0f0 58%,#a8a8a8 78%,#e0e0e0 100%)",
};

const VISA_WORDMARK_PATH =
  "M489.823 143.111C442.988 143.111 401.134 167.393 401.134 212.256C401.134 263.706 " +
  "475.364 267.259 475.364 293.106C475.364 303.989 462.895 313.731 441.6 313.731C411.377 " +
  "313.731 388.789 300.119 388.789 300.119L379.123 345.391C379.123 345.391 405.145 " +
  "356.889 439.692 356.889C490.898 356.889 531.19 331.415 531.19 285.784C531.19 231.419 " +
  "456.652 227.971 456.652 203.981C456.652 195.455 466.887 186.114 488.122 186.114C512.081 " +
  "186.114 531.628 196.014 531.628 196.014L541.087 152.289C541.087 152.289 519.818 143.111 " +
  "489.823 143.111ZM61.3294 146.411L60.1953 153.011C60.1953 153.011 79.8988 156.618 " +
  "97.645 163.814C120.495 172.064 122.122 176.868 125.971 191.786L167.905 353.486H224.118" +
  "L310.719 146.411H254.635L198.989 287.202L176.282 167.861C174.199 154.203 163.651 " +
  "146.411 150.74 146.411H61.3294ZM333.271 146.411L289.275 353.486H342.756L386.598 " +
  "146.411H333.271ZM631.554 146.411C618.658 146.411 611.825 153.318 606.811 165.386L528.458 " +
  "353.486H584.542L595.393 322.136H663.72L670.318 353.486H719.805L676.633 146.411H631.554Z" +
  "M638.848 202.356L655.473 280.061H610.935L638.848 202.356Z";

function NetworkMark({ network }: { network: Network }) {
  if (network === "MASTERCARD") {
    return (
      <span className="flex flex-col items-center">
        <svg viewBox="0 0 40 24" style={{ width: "11cqw" }} aria-hidden>
          <defs><clipPath id="mc-lens"><circle cx="25.2" cy="12" r="12" /></clipPath></defs>
          <circle cx="12" cy="12" r="12" fill="#EB001B" />
          <circle cx="25.2" cy="12" r="12" fill="#F79E1B" />
          <circle cx="12" cy="12" r="12" fill="#FF5F00" clipPath="url(#mc-lens)" />
        </svg>
      </span>
    );
  }
  if (network === "VISA") {
    return (
      <svg viewBox="60 143 660 214" style={{ width: "15cqw" }} aria-hidden>
        <path d={VISA_WORDMARK_PATH} fill="#FFFFFF" fillRule="evenodd" />
      </svg>
    );
  }
  return (
    <span className="relative flex items-center overflow-hidden rounded-sm" style={{ background: "#00425F", width: "18cqw", height: "7cqw" }} aria-hidden>
      <span className="absolute left-[9%] rounded-full" style={{ background: "#EE312A", width: "5.2cqw", height: "5.2cqw" }} />
      <span className="relative ml-[12%] font-extrabold leading-none text-white" style={{ fontSize: "4.8cqw" }}>Verve</span>
    </span>
  );
}

export function CardFace({ network }: { network: Network }) {
  const f = FACES[network];
  const ramp = f.stops.map((c, i) => `${c} ${f.at[i]}%`).join(",");
  return (
    <div
      className="relative aspect-[1.586] w-full overflow-hidden rounded-2xl border border-white/15 p-[6%] text-white shadow-e3"
      // A size container, so the type inside (in cqw) scales with the card instead of wrapping.
      style={{ background: `linear-gradient(120deg,${ramp})`, containerType: "inline-size" }}
      role="img"
      aria-label={f.label}
    >
      <div className="pointer-events-none absolute inset-0" style={{ background: "linear-gradient(45deg,rgba(255,255,255,0) 15%,rgba(255,255,255,0.07) 50%,rgba(255,255,255,0) 85%)" }} />
      <div className="pointer-events-none absolute -right-[12%] top-[2%] text-white opacity-10"><PulsePayMark size={168} variant="white" /></div>
      <div className="relative flex h-full flex-col justify-between">
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-2">
            <span className="text-white"><PulsePayMark size={22} variant="white" /></span>
            <span className="flex flex-col">
              <span className="font-bold tracking-[0.12em]" style={BRAND}>PulsePay</span>
              <span className="font-medium tracking-[0.15em] text-white/60" style={SUB}>{f.currency} CARD</span>
            </span>
          </div>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="rotate-90 text-white/55" aria-hidden>
            <path d="M5 12.55a11 11 0 0 1 14.08 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01" />
          </svg>
        </div>
        <div className="h-[22%] w-[15%] rounded-md" style={{ background: CHIP[f.chip] }} />
        <p className="whitespace-nowrap font-semibold tabular-nums tracking-[0.18em]" style={PAN}>
          •••• •••• •••• {f.last4}
        </p>
        <div className="flex items-end gap-3">
          <div className="min-w-0 flex-1">
            <p className="font-medium tracking-[0.12em] text-white/60" style={MICRO}>CARD HOLDER</p>
            <p className="truncate font-semibold" style={VALUE}>YOUR NAME</p>
          </div>
          <div>
            <p className="font-medium tracking-[0.12em] text-white/60" style={MICRO}>EXPIRES</p>
            <p className="font-semibold tabular-nums" style={VALUE}>08/29</p>
          </div>
          <NetworkMark network={network} />
        </div>
      </div>
    </div>
  );
}

/**
 * The three cards cascaded up and to the right, the front card at the bottom left. Each card behind
 * sticks out to the right of the one in front, so all three network marks are visible.
 */
export default function CardStack() {
  const order: Network[] = ["VISA", "MASTERCARD", "VERVE"];
  return (
    <div className="relative h-full w-full" role="group" aria-label="PulsePay naira and dollar cards">
      {order.map((n, i) => (
        <div
          key={n}
          className="absolute w-[64%]"
          style={{ left: `${(2 - i) * 18}%`, top: `${i * 13}%`, zIndex: i + 1 }}
        >
          <CardFace network={n} />
        </div>
      ))}
    </div>
  );
}

export function SingleCard({ network }: { network: Network }) {
  return (
    <div className="w-[78%] rotate-[-6deg]">
      <CardFace network={network} />
    </div>
  );
}
