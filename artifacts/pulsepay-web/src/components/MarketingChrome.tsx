import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Menu, X } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { Logo } from "@/components/Logo";
import { NAV } from "@/features/marketing/content";
import { SiteFooter, SmartLink } from "@/features/marketing/Sections";

/**
 * Shell for the public inner pages (features, security, FAQ, contact…). Same header and footer
 * as the landing page; copy comes from features/marketing/content.ts.
 *
 * On these pages the "#fees" link has no section to land on, so it points at the landing page's.
 */
const hrefFor = (href: string) => (href.startsWith("#") ? `/${href}` : href);
const LINKS = [...NAV.links.map((l) => ({ ...l, href: hrefFor(l.href) })), { label: "Contact", href: "/contact" }];

export function MarketingNav() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [location] = useLocation();

  return (
    <header className="sticky top-0 z-50 border-b border-mk-hero-ink/10 bg-mk-hero">
      <div className="mk-container flex h-16 items-center justify-between gap-6">
        <div className="flex items-center gap-10">
          <Logo tone="onBrand" />
          <nav className="hidden items-center gap-7 text-body-strong text-mk-hero-ink lg:flex" aria-label="Main">
            {LINKS.map((l) => (
              <SmartLink
                key={l.href}
                href={l.href}
                className={location === l.href ? "underline underline-offset-4" : "hover:underline hover:underline-offset-4"}
                testId={`nav-${l.href.replace(/[/#]/g, "")}`}
              >
                {l.label}
              </SmartLink>
            ))}
          </nav>
        </div>
        <div className="hidden items-center gap-2 lg:flex">
          <Link href="/login" className="mk-pill mk-pill-sm text-mk-hero-ink hover:bg-mk-ink/10" data-testid="link-login-nav">{NAV.signIn}</Link>
          <Link href="/signup" className="mk-pill mk-pill-sm bg-mk-ink text-mk-on-ink hover:bg-foreground/90" data-testid="link-getstarted-nav">{NAV.signUp}</Link>
        </div>
        <button
          type="button"
          className="tap-target flex items-center justify-center rounded-full text-mk-hero-ink hover:bg-mk-ink/10 lg:hidden"
          onClick={() => setMobileOpen(!mobileOpen)}
          aria-label={mobileOpen ? "Close menu" : "Open menu"}
          aria-expanded={mobileOpen}
        >
          {mobileOpen ? <X className="h-6 w-6" /> : <Menu className="h-6 w-6" />}
        </button>
      </div>
      <AnimatePresence>
        {mobileOpen && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden border-t border-mk-hero-ink/10 bg-mk-page lg:hidden"
          >
            <div className="mk-container space-y-1 py-4">
              {LINKS.map((l) => (
                <SmartLink key={l.href} href={l.href} onClick={() => setMobileOpen(false)} className="block rounded-xl px-3 py-3 text-heading text-foreground hover:bg-mk-subtle">
                  {l.label}
                </SmartLink>
              ))}
              <div className="grid grid-cols-2 gap-3 pt-3">
                <Link href="/login" className="mk-pill border-2 border-mk-ink text-foreground">{NAV.signIn}</Link>
                <Link href="/signup" className="mk-pill bg-mk-ink text-mk-on-ink">{NAV.signUp}</Link>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}

export const MarketingFooter = SiteFooter;

export function MarketingPage({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col overflow-x-hidden bg-mk-page text-foreground">
      <MarketingNav />
      <main className="flex-1">{children}</main>
      <SiteFooter />
    </div>
  );
}

export function MarketingHeader({ eyebrow, title, subtitle }: { eyebrow: string; title: React.ReactNode; subtitle?: string }) {
  return (
    <section className="bg-mk-hero text-mk-hero-ink">
      <div className="mk-container pt-14 pb-16 text-center sm:pt-20 sm:pb-24">
        <p className="mk-eyebrow">{eyebrow}</p>
        <h1 className="mk-display-lg mx-auto mt-4 max-w-4xl">{title}</h1>
        {subtitle && <p className="mk-lede mx-auto mt-6 max-w-2xl">{subtitle}</p>}
      </div>
    </section>
  );
}
