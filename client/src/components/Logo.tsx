import { Activity } from "lucide-react";

export function Logo({ className = "" }: { className?: string }) {
  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <div className="relative flex items-center justify-center">
        <div className="w-10 h-10 rounded-xl bg-primary flex items-center justify-center shadow-lg shadow-primary/30">
          <Activity className="text-white w-6 h-6 animate-pulse" />
        </div>
        <div className="absolute -top-1 -right-1 w-3 h-3 bg-accent rounded-full border-2 border-background animate-bounce" />
      </div>
      <span className="text-xl font-display font-bold text-foreground tracking-tight">
        Pay<span className="text-primary">Pulse</span>
      </span>
    </div>
  );
}
