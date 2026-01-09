import generatedLogo from "@assets/generated_images/flash-style_lightning_pulse_icon_logo.png";
import { Link } from "wouter";

export function Logo({ className = "" }: { className?: string }) {
  return (
    <Link href="/">
      <div className={`flex items-center gap-2 cursor-pointer group ${className}`}>
        <div className="relative flex items-center justify-center">
          <div className="w-10 h-10 rounded-xl bg-primary flex items-center justify-center shadow-lg shadow-primary/30 transition-transform group-hover:scale-105 overflow-hidden">
            <img 
              src={generatedLogo} 
              alt="PayPulse Logo" 
              className="w-8 h-8 object-contain brightness-0 invert" 
            />
          </div>
          <div className="absolute -top-1 -right-1 w-3 h-3 bg-accent rounded-full border-2 border-background animate-bounce" />
        </div>
        <span className="text-xl font-display font-bold text-foreground tracking-tight">
          Pay<span className="text-primary">Pulse</span>
        </span>
      </div>
    </Link>
  );
}
