import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Landmark } from "lucide-react";
import { bankTile, normaliseBankName } from "@workspace/nigeria";

export interface BankLogoProps {
  code?: string | null;
  name?: string | null;
  /** The logo the bank list already carries. Looked up from that list when not passed. */
  logoUrl?: string | null;
  size?: "sm" | "md" | "lg";
  className?: string;
  decorative?: boolean;
}

interface BankRow {
  code: string;
  name: string;
  logoUrl?: string | null;
}

const TILE = {
  sm: "w-8 h-8",
  md: "w-11 h-11",
  lg: "w-12 h-12",
} as const;

const ICON = { sm: "w-4 h-4", md: "w-5 h-5", lg: "w-6 h-6" } as const;

/**
 * The bank's own logo, as the mobile app shows it. A bank with no logo gets a bank building in the
 * theme colour, never a tile of letters.
 */
export function BankLogo({
  code,
  name,
  logoUrl,
  size = "md",
  className = "",
  decorative = false,
}: BankLogoProps) {
  const [failed, setFailed] = useState(false);
  // Same key as the Transfer page, so this shares its cached list.
  const banksQ = useQuery<BankRow[]>({
    queryKey: ["/api/transfers/banks"],
    staleTime: 60 * 60 * 1000,
    enabled: !logoUrl && !!(code || name),
    retry: false,
  });

  if (!code && !name) return null;

  let url = logoUrl ?? null;
  if (!url) {
    const key = normaliseBankName(name ?? "");
    url =
      (banksQ.data ?? []).find(
        (b) => (code && b.code === code) || (key && normaliseBankName(b.name) === key),
      )?.logoUrl ?? null;
  }
  const show = !!url && url.startsWith("https://") && !failed;
  const label = bankTile({ code, name }).label || name || "Bank";
  const a11y = decorative ? { "aria-hidden": true as const } : { role: "img", "aria-label": label };

  if (show) {
    return (
      <span
        className={`${TILE[size]} shrink-0 rounded-full overflow-hidden bg-white flex items-center justify-center ${className}`}
        title={label}
        {...a11y}
      >
        <img src={url!} alt="" className="w-full h-full object-cover" loading="lazy" onError={() => setFailed(true)} />
      </span>
    );
  }

  return (
    <span
      className={`${TILE[size]} shrink-0 rounded-full bg-primary text-primary-foreground flex items-center justify-center ${className}`}
      title={label}
      {...a11y}
    >
      <Landmark className={ICON[size]} aria-hidden />
    </span>
  );
}
