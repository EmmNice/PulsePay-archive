import generatedLogo from "@assets/generated_images/two-color_professional_lightning_logo.png";
import { Link } from "wouter";
import { useAuth } from "@/hooks/use-auth";

export function Logo({ className = "" }: { className?: string }) {
  const { isAuthenticated } = useAuth();
  const dest = isAuthenticated ? "/dashboard" : "/";

  return (
    <Link href={dest}>
      <div className={`flex items-center gap-2 cursor-pointer group ${className}`}>
        <div className="relative flex items-center justify-center">
          <div className="w-10 h-10 rounded-xl bg-primary flex items-center justify-center shadow-lg shadow-primary/30 transition-transform group-hover:scale-105 overflow-hidden">
            <img 
              src={generatedLogo} 
              alt="PulsePay Logo" 
              className="w-full h-full object-cover" 
            />
          </div>
          <div className="absolute -top-1 -right-1 w-3 h-3 bg-accent rounded-full border-2 border-background animate-bounce" />
        </div>
        <span className="text-xl font-display font-bold text-foreground tracking-tight">
          Pulse<span className="text-primary">Pay</span>
        </span>
      </div>
    </Link>
  );
}
