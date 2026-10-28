import { Link } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { PulsePayLockup } from "@/components/brand/PulsePayMark";

export function Logo({
  className = "",
  tone = "auto",
  size = 36,
}: {
  className?: string;
  tone?: "auto" | "onDark" | "onLight" | "onPrimary" | "onBrand";
  size?: number;
}) {
  const { isAuthenticated } = useAuth();
  const dest = isAuthenticated ? "/dashboard" : "/";

  return (
    <Link href={dest} aria-label="PulsePay home">
      {}
      <div
        className={`inline-flex shrink-0 cursor-pointer items-center transition-transform hover:scale-[1.02] ${className}`}
      >
        <PulsePayLockup size={size} tone={tone} />
      </div>
    </Link>
  );
}
