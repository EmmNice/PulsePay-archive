import { Link } from "wouter";

export default function NotFound() {
  return (
    <div className="min-h-screen w-full flex flex-col items-center justify-center px-6 bg-background">
      {/* Logo */}
      <div className="flex items-center gap-2.5 mb-10">
        <svg width="40" height="40" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
          <rect width="36" height="36" rx="10" fill="hsl(var(--primary))" />
          <path d="M21 5L10 20H18L15 31L26 16H18L21 5Z" fill="white" strokeLinejoin="round" />
        </svg>
        <span className="text-xl font-bold text-foreground tracking-tight">
          Pulse<span className="text-primary">Pay</span>
        </span>
      </div>

      {/* 404 visual */}
      <div className="text-center max-w-sm">
        <div className="w-20 h-20 rounded-3xl bg-primary/10 flex items-center justify-center mx-auto mb-6">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="hsl(var(--primary))" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10"/>
            <line x1="12" y1="8" x2="12" y2="12"/>
            <line x1="12" y1="16" x2="12.01" y2="16"/>
          </svg>
        </div>

        <p className="text-5xl font-extrabold text-foreground mb-3 tracking-tight">404</p>
        <h1 className="text-xl font-bold text-foreground mb-2">Page not found</h1>
        <p className="text-sm text-muted-foreground leading-relaxed mb-8">
          The page you're looking for doesn't exist or has been moved.
        </p>

        <Link href="/dashboard">
          <button className="w-full py-3.5 rounded-2xl bg-primary-fill text-primary-foreground font-semibold text-sm hover:bg-primary/90 transition-colors active:scale-[0.98] mb-3">
            Go to Dashboard
          </button>
        </Link>
        <Link href="/">
          <button className="w-full py-3.5 rounded-2xl border border-border bg-card text-foreground font-semibold text-sm hover:bg-muted/40 transition-colors">
            Back to Home
          </button>
        </Link>
      </div>

      <p className="mt-10 text-xs text-muted-foreground/50">PulsePay · Secure Digital Banking</p>
    </div>
  );
}
