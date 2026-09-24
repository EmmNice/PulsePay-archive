import { bankTile } from "@workspace/nigeria";

export interface BankLogoProps {
  code?: string | null;
  name?: string | null;
  size?: "sm" | "md" | "lg";
  className?: string;
  decorative?: boolean;
}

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

  if (!tile.short) return null;

  return (
    <span
      className={`${TILE[size]} shrink-0 rounded-lg flex items-center justify-center font-bold tracking-tight leading-none text-center ${className}`}
      style={{ backgroundColor: tile.bg, color: tile.fg }}
      title={tile.label || undefined}
      {...(decorative
        ? { "aria-hidden": true }
        : { role: "img", "aria-label": tile.label || tile.short })}
    >
      {tile.short}
    </span>
  );
}
