import { Link } from "wouter";
import { useAuth } from "@/hooks/use-auth";

// Geometric angular arrow/chevron brand mark — blue faceted shape pointing up-right
function PulsePayIcon({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect width="36" height="36" rx="10" fill="#0052FF" />
      {/* Back chevron layer (darker blue) */}
      <path
        d="M10 26L18 18L10 10L14 10L22 18L14 26Z"
        fill="#003FCC"
      />
      {/* Front chevron layer (lighter blue/white) */}
      <path
        d="M16 26L24 18L16 10L20 10L28 18L20 26Z"
        fill="white"
        fillOpacity="0.95"
      />
    </svg>
  );
}

export function Logo({ className = "" }: { className?: string }) {
  const { isAuthenticated } = useAuth();
  const dest = isAuthenticated ? "/dashboard" : "/";

  return (
    <Link href={dest}>
      <div className={`flex items-center gap-2.5 cursor-pointer group ${className}`}>
        <div className="transition-transform group-hover:scale-105 shrink-0">
          <PulsePayIcon size={36} />
        </div>
        <span className="text-xl font-bold text-foreground tracking-tight">
          Pulse<span className="text-primary">Pay</span>
        </span>
      </div>
    </Link>
  );
}
