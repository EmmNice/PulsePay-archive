import { ShieldCheck, Lock, Fingerprint } from "lucide-react";

const BADGES = [
  { icon: ShieldCheck, label: "Fraud screening on every payment" },
  { icon: Lock, label: "256-bit encryption" },
  { icon: Fingerprint, label: "PIN on every payment" },
];

export function TrustBadges() {
  return (
    <div className="flex items-center justify-center gap-4 flex-wrap mt-6">
      {BADGES.map((b) => (
        <div key={b.label} className="flex items-center gap-1.5 text-muted-foreground">
          <b.icon className="w-3.5 h-3.5 opacity-60" />
          <span className="text-xs font-medium">{b.label}</span>
        </div>
      ))}
    </div>
  );
}
