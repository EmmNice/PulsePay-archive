import { useId, useMemo, useState } from "react";
import { Link } from "wouter";
import { ArrowRight, Check, ChevronDown, Clock, Lock } from "lucide-react";
import { Logo } from "@/components/Logo";
import { formatNaira } from "@/lib/format";
import {
  CALCULATOR,
  FAQS,
  FEES,
  FINAL_CTA,
  FOOTER,
  HERO,
  PRODUCT_ROWS,
  SECURITY,
  SERVICES,
  SUPPORT,
} from "./content";
import { bankTransferFee, feeRows, usePublicPricing } from "./pricing";
import { ProductScreen } from "./PhoneScreens";

/* ── Shared pieces ──────────────────────────────────────────────────────────── */

/** A link that is a route for paths and a plain anchor for hashes and mailto (wouter treats a hash as a path). */
export function SmartLink({ href, className, children, testId, onClick }: { href: string; className?: string; children: React.ReactNode; testId?: string; onClick?: () => void }) {
  if (href.startsWith("/") && !href.includes("#")) {
    return (
      <Link href={href} className={className} data-testid={testId} onClick={onClick}>
        {children}
      </Link>
    );
  }
  return (
    <a href={href} className={className} data-testid={testId} onClick={onClick}>
      {children}
    </a>
  );
}

function SectionHeading({ eyebrow, title, lede, onInk = false, center = false }: { eyebrow: string; title: string; lede?: string; onInk?: boolean; center?: boolean }) {
  return (
    <div className={`max-w-3xl ${center ? "mx-auto text-center" : ""}`}>
      <p className={`mk-eyebrow ${onInk ? "text-mk-on-ink-muted" : "text-accent-foreground"}`}>{eyebrow}</p>
      <h2 className={`mk-display-lg mt-3 ${onInk ? "text-mk-on-ink" : "text-foreground"}`}>{title}</h2>
      {lede && <p className={`mk-lede mt-5 ${onInk ? "text-mk-on-ink-muted" : "text-muted-foreground"}`}>{lede}</p>}
    </div>
  );
}

/* ── Hero ───────────────────────────────────────────────────────────────────── */

export function Hero() {
  return (
    <section className="bg-mk-hero text-mk-hero-ink" aria-labelledby="hero-title">
      <div className="mk-container pt-14 pb-16 text-center sm:pt-20 lg:pt-24">
        <h1 id="hero-title" className="mk-display-xl mx-auto max-w-6xl">
          {HERO.headline.map((line) => (
            <span key={line} className="block lg:whitespace-nowrap">
              {line}
            </span>
          ))}
        </h1>
        <p className="mk-lede mx-auto mt-6 max-w-2xl">{HERO.lede}</p>
        <div className="mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <Link href={HERO.primaryCta.href} className="mk-pill mk-pill-lg w-full bg-mk-ink text-mk-on-ink hover:bg-foreground/90 sm:w-auto" data-testid="button-hero-signup">
            {HERO.primaryCta.label}
          </Link>
          <a href={HERO.secondaryCta.href} className="mk-pill mk-pill-lg w-full border-2 border-mk-ink text-mk-hero-ink hover:bg-mk-ink hover:text-mk-on-ink sm:w-auto">
            {HERO.secondaryCta.label}
          </a>
        </div>
        <ul className="mt-7 flex flex-wrap items-center justify-center gap-x-6 gap-y-2 text-label font-semibold">
          {HERO.assurances.map((a) => (
            <li key={a} className="flex items-center gap-1.5">
              <Check className="h-4 w-4" strokeWidth={3} /> {a}
            </li>
          ))}
        </ul>
        <div className="mt-12 sm:mt-16">
          <TransferCalculator />
        </div>
      </div>
    </section>
  );
}

/* ── Calculator: the fee, before sign-up ───────────────────────────────────── */

function parseAmount(raw: string): number {
  const n = Number(raw.replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

export function TransferCalculator() {
  const inputId = useId();
  const [raw, setRaw] = useState(CALCULATOR.defaultAmount.toLocaleString("en-NG"));
  const amount = parseAmount(raw);
  const { data, isLoading, isError } = usePublicPricing();

  const quote = useMemo(() => {
    if (!data) return null;
    const fee = bankTransferFee(data, amount);
    return { fee, minimum: data.bankTransfer.minimumAmount };
  }, [data, amount]);

  const feeText = isLoading
    ? CALCULATOR.loading
    : isError || !quote
      ? CALCULATOR.unavailable
      : quote.fee === null
        ? CALCULATOR.belowMinimum(formatNaira(quote.minimum, { kobo: false }))
        : formatNaira(quote.fee);

  return (
    <div className="mk-panel mx-auto max-w-lg bg-mk-page p-5 text-left text-foreground shadow-e3 sm:p-7" data-testid="transfer-calculator">
      <p className="text-subheading text-foreground">{CALCULATOR.title}</p>

      <label htmlFor={inputId} className="mt-5 block text-label text-muted-foreground">
        {CALCULATOR.youSend}
      </label>
      <div className="mk-card mt-2 flex items-center gap-3 border-2 border-mk-line px-4 py-3 focus-within:border-foreground">
        <span className="mk-display-md text-muted-foreground">₦</span>
        <input
          id={inputId}
          inputMode="decimal"
          autoComplete="off"
          value={raw}
          onChange={(e) => {
            const n = parseAmount(e.target.value);
            setRaw(e.target.value === "" ? "" : n.toLocaleString("en-NG"));
          }}
          className="mk-display-md min-w-0 flex-1 bg-transparent tabular-nums text-foreground outline-none"
          data-testid="input-calculator-amount"
        />
        <span className="rounded-full bg-mk-panel px-3 py-1.5 text-label font-bold">NGN</span>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {CALCULATOR.quickAmounts.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => setRaw(q.toLocaleString("en-NG"))}
            className="min-h-tap rounded-full border border-mk-line px-4 text-label font-semibold text-foreground hover:border-foreground"
          >
            {formatNaira(q, { kobo: false })}
          </button>
        ))}
      </div>

      <dl className="mt-6 space-y-3 border-t border-mk-line pt-5">
        <div className="flex items-center justify-between gap-4">
          <dt className="text-body text-muted-foreground">{CALCULATOR.fee}</dt>
          <dd className="text-body-strong text-right text-foreground" data-testid="text-calculator-fee">{feeText}</dd>
        </div>
        <div className="flex items-center justify-between gap-4">
          <dt className="text-body text-muted-foreground">{CALCULATOR.total}</dt>
          <dd className="text-body-strong tabular-nums text-foreground">
            {quote?.fee != null ? formatNaira(amount + quote.fee) : "\u2014"}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-4">
          <dt className="text-body text-muted-foreground">{CALCULATOR.recipientGets}</dt>
          <dd className="text-heading tabular-nums text-foreground">{amount > 0 ? formatNaira(amount) : "\u2014"}</dd>
        </div>
        <div className="flex items-center justify-between gap-4">
          <dt className="flex items-center gap-1.5 text-body text-muted-foreground">
            <Clock className="h-4 w-4" /> {CALCULATOR.arrives}
          </dt>
          <dd className="text-body-strong text-foreground">{CALCULATOR.arrivesValue}</dd>
        </div>
      </dl>

      <Link href={CALCULATOR.cta.href} className="mk-pill mk-pill-lg mt-6 w-full bg-primary-fill text-primary-foreground hover:bg-primary-hover">
        {CALCULATOR.cta.label}
      </Link>
    </div>
  );
}

/* ── Product rows ──────────────────────────────────────────────────────────── */

export function ProductRows() {
  return (
    <section id="product" className="bg-mk-page">
      {PRODUCT_ROWS.map((row, i) => {
        const flip = i % 2 === 1;
        return (
          <div key={row.id} className={i % 2 === 1 ? "bg-mk-subtle" : ""}>
            <div className="mk-container mk-section grid items-center gap-12 lg:grid-cols-2 lg:gap-20">
              <div className={flip ? "lg:order-2" : ""}>
                <p className="mk-eyebrow text-accent-foreground">{row.eyebrow}</p>
                <h2 className="mk-display-lg mt-3 text-foreground">{row.title}</h2>
                <p className="mk-lede mt-5 text-muted-foreground">{row.body}</p>
                <ul className="mt-7 space-y-3">
                  {row.points.map((p) => (
                    <li key={p} className="flex items-start gap-3 text-body-strong text-foreground">
                      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-mk-ink text-mk-on-ink">
                        <Check className="h-3 w-3" strokeWidth={3} />
                      </span>
                      {p}
                    </li>
                  ))}
                </ul>
              </div>
              <div className={`mk-panel flex justify-center bg-mk-panel px-6 py-10 sm:py-14 ${flip ? "lg:order-1" : ""}`}>
                <ProductScreen id={row.screen} label={`${row.eyebrow} screen in the PulsePay app`} />
              </div>
            </div>
          </div>
        );
      })}
    </section>
  );
}

/* ── Everything in the app ─────────────────────────────────────────────────── */

export function ServicesGrid({ eyebrow = "Everything in one app", title = "One app for the money things you do every day." }: { eyebrow?: string; title?: string }) {
  return (
    <section className="mk-section bg-mk-page">
      <div className="mk-container">
        <SectionHeading eyebrow={eyebrow} title={title} />
        <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {SERVICES.map(({ icon: Icon, title: t, body }) => (
            <div key={t} className="mk-card border border-mk-line bg-mk-page p-6">
              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-primary-surface text-accent-foreground">
                <Icon className="h-5 w-5" />
              </div>
              <p className="mt-5 text-subheading text-foreground">{t}</p>
              <p className="mt-1.5 text-body text-muted-foreground">{body}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ── Security ──────────────────────────────────────────────────────────────── */

export function SecurityBand({ showLink = true }: { showLink?: boolean }) {
  return (
    <section id="security" className="mk-section scroll-mt-16 bg-mk-ink text-mk-on-ink">
      <div className="mk-container">
        <SectionHeading eyebrow={SECURITY.eyebrow} title={SECURITY.title} lede={SECURITY.lede} onInk />
        <div className="mt-12 grid gap-px overflow-hidden mk-card bg-mk-on-ink/10 sm:grid-cols-2 lg:grid-cols-3">
          {SECURITY.points.map(({ icon: Icon, title, body }) => (
            <div key={title} className="bg-mk-ink p-6 sm:p-8">
              <Icon className="h-7 w-7 text-primary" />
              <p className="mt-5 text-heading text-mk-on-ink">{title}</p>
              <p className="mt-2 text-body text-mk-on-ink-muted">{body}</p>
            </div>
          ))}
        </div>
        <div className="mt-10 flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-center gap-2.5 text-body-strong text-mk-on-ink">
            <Lock className="h-5 w-5 text-primary" /> {SECURITY.custody}
          </p>
          {showLink && (
            <Link href={SECURITY.cta.href} className="mk-pill border-2 border-mk-on-ink/40 text-mk-on-ink hover:border-mk-on-ink">
              {SECURITY.cta.label} <ArrowRight className="h-4 w-4" />
            </Link>
          )}
        </div>
      </div>
    </section>
  );
}

/* ── Fees ──────────────────────────────────────────────────────────────────── */

export function FeesSection() {
  const { data, isLoading, isError } = usePublicPricing();
  const rows = data ? feeRows(data) : null;
  return (
    <section id="fees" className="mk-section scroll-mt-16 bg-mk-subtle">
      <div className="mk-container grid gap-12 lg:grid-cols-5 lg:gap-16">
        <div className="lg:col-span-2">
          <SectionHeading eyebrow={FEES.eyebrow} title={FEES.title} lede={FEES.lede} />
          <p className="mt-6 text-body text-muted-foreground">{FEES.footnote}</p>
        </div>
        <div className="lg:col-span-3">
          <div className="mk-panel bg-mk-page p-2 sm:p-4" data-testid="fee-table">
            {isLoading && <p className="p-6 text-body text-muted-foreground">{FEES.loading}</p>}
            {(isError || (!isLoading && !rows)) && <p className="p-6 text-body text-muted-foreground">{FEES.unavailable}</p>}
            {rows && (
              <dl>
                {rows.map((r) => (
                  <div key={r.label} className="flex flex-col gap-1 border-b border-mk-line px-4 py-5 last:border-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <dt className="text-body-strong text-foreground">{r.label}</dt>
                    <dd className="text-heading text-foreground sm:text-right">{r.value}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
          {data && (
            <p className="mt-4 px-2 text-caption text-muted-foreground">
              {FEES.words.minimum(formatNaira(data.bankTransfer.minimumAmount, { kobo: false }))}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

/* ── Support ───────────────────────────────────────────────────────────────── */

export function SupportSection() {
  return (
    <section className="mk-section bg-mk-page">
      <div className="mk-container">
        <SectionHeading eyebrow={SUPPORT.eyebrow} title={SUPPORT.title} lede={SUPPORT.lede} />
        <div className="mt-12 grid gap-4 md:grid-cols-3">
          {SUPPORT.channels.map(({ icon: Icon, title, body, action }) => (
            <div key={title} className="mk-panel flex flex-col bg-mk-subtle p-7">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-mk-ink text-mk-on-ink">
                <Icon className="h-5 w-5" />
              </div>
              <p className="mt-6 text-heading text-foreground">{title}</p>
              <p className="mt-2 flex-1 text-body text-muted-foreground">{body}</p>
              {action && (
                <SmartLink href={action.href} className="mt-6 inline-flex items-center gap-1.5 text-body-strong text-foreground underline underline-offset-4 hover:text-accent-foreground">
                  {action.label} <ArrowRight className="h-4 w-4" />
                </SmartLink>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ── FAQ ───────────────────────────────────────────────────────────────────── */

export function FaqSection({ items = FAQS }: { items?: Array<{ q: string; a: string }> }) {
  const [open, setOpen] = useState<number | null>(0);
  return (
    <section id="faq" className="mk-section scroll-mt-16 bg-mk-subtle">
      <div className="mk-container grid gap-10 lg:grid-cols-5 lg:gap-16">
        <div className="lg:col-span-2">
          <SectionHeading eyebrow="FAQ" title="Questions, answered." />
        </div>
        <div className="lg:col-span-3">
          {items.map((f, i) => {
            const isOpen = open === i;
            return (
              <div key={f.q} className="border-b border-mk-line">
                <button
                  type="button"
                  onClick={() => setOpen(isOpen ? null : i)}
                  aria-expanded={isOpen}
                  className="flex min-h-tap w-full items-center justify-between gap-6 py-5 text-left"
                  data-testid={`faq-${i}`}
                >
                  <span className="text-heading text-foreground">{f.q}</span>
                  <ChevronDown className={`h-5 w-5 shrink-0 text-foreground transition-transform ${isOpen ? "rotate-180" : ""}`} />
                </button>
                {isOpen && <p className="pb-6 pr-10 text-body text-muted-foreground">{f.a}</p>}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

/* ── Final call to action ──────────────────────────────────────────────────── */

export function FinalCta() {
  return (
    <section className="mk-section bg-mk-page">
      <div className="mk-container">
        <div className="mk-panel bg-mk-hero px-6 py-14 text-center text-mk-hero-ink sm:px-12 sm:py-20">
          <h2 className="mk-display-lg mx-auto max-w-3xl">{FINAL_CTA.title}</h2>
          <p className="mk-lede mx-auto mt-5 max-w-xl">{FINAL_CTA.lede}</p>
          <div className="mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link href={FINAL_CTA.cta.href} className="mk-pill mk-pill-lg w-full bg-mk-ink text-mk-on-ink hover:bg-foreground/90 sm:w-auto" data-testid="button-cta-getstarted">
              {FINAL_CTA.cta.label} <ArrowRight className="h-5 w-5" />
            </Link>
            <Link href={FINAL_CTA.secondary.href} className="mk-pill mk-pill-lg w-full border-2 border-mk-ink hover:bg-mk-ink hover:text-mk-on-ink sm:w-auto">
              {FINAL_CTA.secondary.label}
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ── Footer ────────────────────────────────────────────────────────────────── */

export function SiteFooter() {
  return (
    <footer className="border-t border-mk-line bg-mk-page">
      <div className="mk-container py-14">
        <div className="grid gap-10 md:grid-cols-5">
          <div className="md:col-span-2">
            <Logo />
            <p className="mt-4 max-w-xs text-body text-muted-foreground">{FOOTER.blurb}</p>
          </div>
          {FOOTER.columns.map((col) => (
            <div key={col.title}>
              <p className="text-label font-bold uppercase tracking-wider text-foreground">{col.title}</p>
              <ul className="mt-4 space-y-3">
                {col.links.map((l) => (
                  <li key={l.label}>
                    <SmartLink href={l.href} className="text-body text-muted-foreground hover:text-foreground" testId={l.testId}>
                      {l.label}
                    </SmartLink>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <p className="mt-12 border-t border-mk-line pt-6 text-caption text-muted-foreground">{FOOTER.legal(new Date().getFullYear())}</p>
      </div>
    </footer>
  );
}
