import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Menu, X } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Logo } from "@/components/Logo";

const NAV_LINKS = [
  { label: "Features", href: "/features" },
  { label: "How it works", href: "/how-it-works" },
  { label: "Security", href: "/security" },
  { label: "FAQ", href: "/faq" },
  { label: "Contact", href: "/contact" },
];

export function MarketingNav() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [location] = useLocation();

  return (
    <header className="sticky top-0 z-50 bg-background/80 border-b border-border">
      <div className="max-w-7xl mx-auto px-5 h-16 flex items-center justify-between">
        <Logo />
        <nav className="hidden md:flex items-center gap-8 text-sm font-medium text-muted-foreground">
          {NAV_LINKS.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              className={`cursor-pointer transition-colors ${location === l.href ? "text-primary font-semibold" : "hover:text-foreground"}`}
              data-testid={`nav-${l.href.replace("/", "")}`}
            >
              {l.label}
            </Link>
          ))}
        </nav>
        <div className="hidden md:flex items-center gap-3">
          <Link href="/login">
            <Button variant="ghost" className="font-semibold text-foreground" data-testid="link-login-nav">Sign in</Button>
          </Link>
          <Link href="/signup">
            <Button className="rounded-full px-6 font-semibold shadow-md " data-testid="link-getstarted-nav">
              Open Account
            </Button>
          </Link>
        </div>
        <button className="md:hidden p-2 rounded-xl hover:bg-muted transition-colors" onClick={() => setMobileOpen(!mobileOpen)} aria-label="Toggle menu">
          {mobileOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
        </button>
      </div>
      <AnimatePresence>
        {mobileOpen && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="md:hidden border-t border-border bg-background px-5 py-4 space-y-1 overflow-hidden"
          >
            {NAV_LINKS.map((l) => (
              <Link
                key={l.href}
                href={l.href}
                className={`block cursor-pointer text-sm font-medium py-2.5 ${location === l.href ? "text-primary" : "text-foreground"}`}
                onClick={() => setMobileOpen(false)}
              >
                {l.label}
              </Link>
            ))}
            <div className="pt-3 flex flex-col gap-2">
              <Link href="/login"><Button variant="outline" className="w-full rounded-full font-semibold">Sign in</Button></Link>
              <Link href="/signup"><Button className="w-full rounded-full font-semibold">Open Account</Button></Link>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}

export function MarketingFooter() {
  return (
    <footer className="border-t border-border bg-background py-12">
      <div className="max-w-7xl mx-auto px-5">
        <div className="grid md:grid-cols-4 gap-10 mb-10">
          <div className="md:col-span-2">
            <Logo />
            <p className="text-sm text-muted-foreground mt-4 max-w-xs leading-relaxed">
              PulsePay is Nigeria's modern digital wallet — built for speed, security and simplicity.
            </p>
          </div>
          <div>
            <p className="text-xs font-bold text-foreground uppercase tracking-widest mb-4">Product</p>
            <div className="space-y-3 text-sm text-muted-foreground">
              <Link href="/features" className="block cursor-pointer hover:text-foreground transition-colors">Features</Link>
              <Link href="/security" className="block cursor-pointer hover:text-foreground transition-colors">Security</Link>
              <Link href="/faq" className="block cursor-pointer hover:text-foreground transition-colors">FAQ</Link>
              <Link href="/contact" className="block cursor-pointer hover:text-foreground transition-colors">Contact Us</Link>
            </div>
          </div>
          <div>
            <p className="text-xs font-bold text-foreground uppercase tracking-widest mb-4">Legal</p>
            <div className="space-y-3 text-sm text-muted-foreground">
              <a href="/privacy" className="block hover:text-foreground transition-colors" data-testid="link-footer-privacy">Privacy Policy</a>
              <a href="/terms" className="block hover:text-foreground transition-colors" data-testid="link-footer-terms">Terms of Service</a>
              {/*
                /contact, not /support. This is the PUBLIC marketing footer, and
                /support is a ProtectedRoute — pointing visitors at it bounced them
                to the login screen from a link labelled "Support". /contact is the
                public path for exactly this.
              */}
              <a href="/contact" className="block hover:text-foreground transition-colors" data-testid="link-footer-support">Support</a>
            </div>
          </div>
        </div>
        <div className="border-t border-border pt-7 flex flex-col sm:flex-row items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">&copy; {new Date().getFullYear()} PulsePay. A product of ENICE Group Technology. All rights reserved.</p>
          <p className="text-xs text-muted-foreground/60">Built for Nigeria 🇳🇬</p>
        </div>
      </div>
    </footer>
  );
}

// Shared page shell for all marketing sub-pages.
export function MarketingPage({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-background flex flex-col overflow-x-hidden text-foreground">
      <MarketingNav />
      <main className="flex-1">{children}</main>
      <MarketingFooter />
    </div>
  );
}

// Consistent page header used at the top of each sub-page.
export function MarketingHeader({ eyebrow, title, subtitle }: { eyebrow: string; title: React.ReactNode; subtitle?: string }) {
  return (
    <section className="relative overflow-hidden bg-muted/50 pt-16 pb-14 lg:pt-24 lg:pb-20">
      <div className="absolute inset-0 bg-[linear-gradient(to_right,#e2e8f010_1px,transparent_1px),linear-gradient(to_bottom,#e2e8f010_1px,transparent_1px)] bg-[size:48px_48px]" />
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[800px] h-[300px] bg-primary/8 rounded-full blur-3xl" />
      <div className="relative max-w-4xl mx-auto px-5 text-center">
        <span className="inline-block rounded-full border border-primary/20 bg-primary/5 px-4 py-1.5 text-xs font-bold uppercase tracking-widest text-primary mb-6">
          {eyebrow}
        </span>
        <h1 className="text-4xl sm:text-5xl lg:text-6xl font-display font-extrabold tracking-tight text-foreground">{title}</h1>
        {subtitle && <p className="mt-6 text-lg text-muted-foreground leading-relaxed max-w-2xl mx-auto">{subtitle}</p>}
      </div>
    </section>
  );
}
