import { Link } from "wouter";
import { ArrowRight, ArrowUp, Check, Clock, ReceiptText } from "lucide-react";
import { useMemo, useState } from "react";
import { formatNaira } from "@/lib/format";
import { CALCULATOR, LANDING, MOCK } from "./content";
import { bankTransferFee, feeRows, usePublicPricing } from "./pricing";
import { ProductScreen } from "./PhoneScreens";
import { SmartLink } from "./Sections";

/**
 * The landing page, section by section. Layout and graphics only — every word is in
 * content.ts (LANDING) and every colour, radius and size is a --mk-* token.
 */

type Tone = "hero" | "ink" | "soft" | "panel";
const TONE: Record<Tone, { bg: string; title: string; body: string; ring: [string, string, string]; icon: string }> = {
  hero: { bg: "bg-mk-hero", title: "text-mk-hero-ink", body: "text-mk-hero-ink", ring: ["bg-mk-hero-ink/10", "bg-mk-hero-ink/10", "bg-mk-page/25"], icon: "text-mk-hero-ink" },
  ink: { bg: "bg-mk-ink", title: "text-mk-on-ink", body: "text-mk-on-ink-muted", ring: ["bg-mk-on-ink/5", "bg-mk-on-ink/5", "bg-mk-on-ink/10"], icon: "text-primary" },
  soft: { bg: "bg-primary-surface", title: "text-foreground", body: "text-foreground", ring: ["bg-mk-page/50", "bg-mk-page/60", "bg-mk-ink"], icon: "text-primary" },
  panel: { bg: "bg-mk-panel", title: "text-foreground", body: "text-muted-foreground", ring: ["bg-mk-page/60", "bg-mk-page/70", "bg-mk-page"], icon: "text-accent-foreground" },
};

function Display({ lines, className = "" }: { lines: readonly string[]; className?: string }) {
  return (
    <>
      {lines.map((l) => (
        <span key={l} className={`block ${className}`}>
          {l}
        </span>
      ))}
    </>
  );
}

function TextLink({ href, children, className = "" }: { href: string; children: React.ReactNode; className?: string }) {
  return (
    <SmartLink href={href} className={`inline-flex items-center gap-1 text-body-strong underline underline-offset-4 ${className}`}>
      {children}
    </SmartLink>
  );
}

/* ── 1. Hero ─────────────────────────────────────────────────────────────── */

export function LandingHero() {
  const h = LANDING.hero;
  return (
    <section className="bg-mk-hero text-mk-hero-ink" aria-labelledby="hero-title">
      <div className="mk-container pt-16 pb-14 text-center sm:pt-24 sm:pb-16">
        <h1 id="hero-title" className="mk-display-xl mx-auto">
          <Display lines={h.headline} className="lg:whitespace-nowrap" />
        </h1>
        <p className="mk-lede mx-auto mt-6 max-w-2xl font-semibold">{h.lede}</p>
        <div className="mt-8 flex flex-col items-center justify-center gap-5 sm:flex-row sm:gap-8">
          <Link href={h.primary.href} className="mk-pill mk-pill-lg w-full bg-mk-ink text-mk-on-ink hover:bg-foreground/90 sm:w-auto" data-testid="button-hero-signup">
            {h.primary.label}
          </Link>
          <TextLink href={h.secondary.href} className="text-mk-hero-ink">{h.secondary.label}</TextLink>
        </div>
      </div>
    </section>
  );
}

/* ── 2. Three hero cards (the band continues behind their top half) ─────── */

function CardGraphic() {
  return (
    <div aria-hidden className="absolute inset-x-0 bottom-0 h-80">
      <div className="mk-card-graphic bottom-24 left-4 rotate-[-12deg] bg-primary-fill">
        <div className="flex h-full flex-col justify-between p-5 text-primary-foreground">
          <div className="flex items-center justify-between">
            <span className="text-subheading">PulsePay</span>
            <span className="text-caption font-semibold opacity-90">NGN</span>
          </div>
          <div className="h-7 w-10 rounded-md bg-primary-foreground/30" />
          <span className="text-body-strong tabular-nums tracking-widest">•••• •••• •••• {MOCK.card.last4}</span>
        </div>
      </div>
      <div className="mk-card-graphic bottom-4 left-16 rotate-[-4deg] bg-mk-page">
        <div className="flex h-full flex-col justify-between p-5 text-foreground">
          <div className="flex items-center justify-between">
            <span className="text-subheading">PulsePay</span>
            <span className="text-caption font-semibold text-muted-foreground">USD</span>
          </div>
          <div>
            <p className="text-caption text-muted-foreground">{MOCK.card.label}</p>
            <p className="text-heading tabular-nums">{MOCK.card.balance}</p>
          </div>
          <span className="text-body-strong tabular-nums tracking-widest text-muted-foreground">•••• 7310</span>
        </div>
      </div>
    </div>
  );
}

function VaultChart() {
  const bars = LANDING.heroCards.vault.chart;
  return (
    <div aria-hidden className="absolute inset-x-7 bottom-8">
      <div className="flex h-56 items-end gap-3">
        {bars.map((b, i) => {
          const last = i === bars.length - 1;
          return (
            <div key={b.label} className="flex h-full flex-1 flex-col items-center justify-end gap-2">
              <div className="relative flex h-full w-full items-end rounded-full bg-mk-page/40">
                <div className={`mk-bar ${last ? "bg-primary-fill" : "bg-mk-ink"}`} style={{ height: `${Math.round(b.value * 100)}%` }}>
                  {last && (
                    <span className="-mt-6 ml-auto mr-auto flex h-12 w-12 -translate-y-6 items-center justify-center rounded-full border-4 border-primary-surface bg-mk-page text-foreground">
                      <ArrowUp className="h-5 w-5" strokeWidth={3} />
                    </span>
                  )}
                </div>
              </div>
              <span className="text-caption font-semibold text-foreground">{b.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function EmbeddedCalculator() {
  const [amount, setAmount] = useState<number>(CALCULATOR.defaultAmount);
  const { data, isLoading } = usePublicPricing();
  const fee = useMemo(() => (data ? bankTransferFee(data, amount) : null), [data, amount]);
  return (
    <div id="send" className="mk-panel scroll-mt-24 bg-mk-page p-5 text-foreground sm:p-7" data-testid="transfer-calculator">
      <div className="flex justify-end">
        <span className="inline-flex items-center gap-2 rounded-full bg-mk-panel px-3 py-1.5 text-label font-semibold">
          <ReceiptText className="h-4 w-4" /> Fee shown before you pay
        </span>
      </div>
      <label htmlFor="calc-amount" className="mt-3 block text-label text-muted-foreground">{CALCULATOR.youSend}</label>
      <div className="mt-1 flex items-center justify-between gap-3">
        <span className="rounded-full bg-mk-panel px-3 py-1.5 text-body-strong">NGN</span>
        <input
          id="calc-amount"
          inputMode="numeric"
          autoComplete="off"
          value={amount ? amount.toLocaleString("en-NG") : ""}
          onChange={(e) => setAmount(Number(e.target.value.replace(/\D/g, "")) || 0)}
          className="mk-display-md min-w-0 flex-1 bg-transparent text-right tabular-nums outline-none"
          data-testid="input-calculator-amount"
        />
      </div>
      <div className="mt-5 flex items-center justify-between gap-3">
        <span className="text-label text-muted-foreground">{CALCULATOR.recipientGets}</span>
        <span className="mk-display-md tabular-nums">{amount ? formatNaira(amount, { kobo: false }) : "\u2014"}</span>
      </div>
      <div className="mt-5 space-y-4 border-t border-mk-line pt-5">
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-mk-line"><Clock className="h-5 w-5" /></span>
          <div>
            <p className="text-caption text-muted-foreground">{CALCULATOR.arrives}</p>
            <p className="text-body-strong">{CALCULATOR.arrivesValue}</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-mk-line"><ReceiptText className="h-5 w-5" /></span>
          <div className="flex-1">
            <p className="text-caption text-muted-foreground">{CALCULATOR.fee}</p>
            <p className="text-body-strong" data-testid="text-calculator-fee">
              {isLoading
                ? CALCULATOR.loading
                : !data
                  ? CALCULATOR.unavailable
                  : fee === null
                    ? CALCULATOR.belowMinimum(formatNaira(data.bankTransfer.minimumAmount, { kobo: false }))
                    : `${formatNaira(fee)} · ${CALCULATOR.total} ${formatNaira(amount + fee)}`}
            </p>
          </div>
        </div>
      </div>
      <Link href={CALCULATOR.cta.href} className="mk-pill mk-pill-lg mt-6 w-full bg-primary-fill text-primary-foreground hover:bg-primary-hover">
        {CALCULATOR.cta.label}
      </Link>
    </div>
  );
}

export function LandingHeroCards() {
  const c = LANDING.heroCards;
  return (
    <section className="relative bg-mk-page">
      <div aria-hidden className="absolute inset-x-0 top-0 h-56 bg-mk-hero" />
      <div className="relative px-3 sm:px-5">
        <div className="mx-auto grid max-w-screen-2xl gap-4 lg:grid-cols-[1fr_1.35fr_1fr]">
          <article className="mk-hero-card bg-mk-ink p-7 sm:p-8">
            <h2 className="text-title text-primary">{c.cards.title}</h2>
            <p className="mt-4 text-body text-mk-on-ink">{c.cards.body}</p>
            <TextLink href={c.cards.link.href} className="mt-2 text-mk-on-ink">{c.cards.link.label}</TextLink>
            <CardGraphic />
          </article>
          <article className="mk-hero-card bg-mk-ink p-3 pt-7 sm:p-4 sm:pt-8">
            <div className="px-4 pb-6 sm:px-4">
              <h2 className="text-title text-primary">{c.send.title}</h2>
              <p className="mt-4 text-body text-mk-on-ink">{c.send.body}</p>
              <TextLink href={c.send.link.href} className="mt-2 text-mk-on-ink">{c.send.link.label}</TextLink>
            </div>
            <EmbeddedCalculator />
          </article>
          <article className="mk-hero-card bg-primary-surface p-7 sm:p-8">
            <h2 className="text-title text-foreground">{c.vault.title}</h2>
            <p className="mt-4 text-body text-foreground">{c.vault.body}</p>
            <TextLink href={c.vault.link.href} className="mt-2 text-foreground">{c.vault.link.label}</TextLink>
            <VaultChart />
          </article>
        </div>
        <p className="mx-auto mt-8 max-w-2xl px-4 text-center text-label text-muted-foreground">{c.footnote}</p>
      </div>
    </section>
  );
}

/* ── 3. Big panel with the live fee schedule ──────────────────────────────── */

export function LandingFeePanel() {
  const f = LANDING.feePanel;
  const { data, isLoading } = usePublicPricing();
  const rows = data ? feeRows(data) : null;
  return (
    <section id="fees" className="scroll-mt-16 bg-mk-page px-3 pt-16 sm:px-5 sm:pt-24">
      <div className="mk-panel mx-auto max-w-screen-2xl bg-mk-hero px-4 py-14 text-mk-hero-ink sm:px-8 sm:py-20">
        <div className="text-center">
          <h2 className="mk-display-lg mx-auto max-w-4xl uppercase"><Display lines={f.title} /></h2>
          <p className="mk-lede mx-auto mt-5 max-w-2xl font-semibold">{f.lede}</p>
          <div className="mt-8 flex flex-col items-center justify-center gap-5 sm:flex-row sm:gap-8">
            <Link href={f.primary.href} className="mk-pill mk-pill-lg w-full bg-mk-ink text-mk-on-ink hover:bg-foreground/90 sm:w-auto">{f.primary.label}</Link>
            <TextLink href={f.secondary.href} className="text-mk-hero-ink">{f.secondary.label}</TextLink>
          </div>
        </div>
        <div className="mk-panel mx-auto mt-12 max-w-5xl bg-mk-page p-4 text-foreground sm:p-8" data-testid="fee-table">
          {isLoading && <p className="p-4 text-body text-muted-foreground">Loading today's fees…</p>}
          {!isLoading && !rows && <p className="p-4 text-body text-muted-foreground">Every fee is shown in the app before you confirm.</p>}
          {rows && (
            <ul className="space-y-3">
              {rows.map((r, i) => (
                <li
                  key={r.label}
                  className={`flex w-full flex-col gap-1 rounded-3xl px-6 py-4 sm:w-[var(--row-w)] sm:flex-row sm:items-center sm:justify-between sm:rounded-full ${i === 0 ? "bg-mk-hero text-mk-hero-ink" : "bg-mk-panel"}`}
                  style={{ "--row-w": `${100 - i * 4}%` } as React.CSSProperties}
                >
                  <span className="text-body-strong">{r.label}</span>
                  <span className={i === 0 ? "mk-display-md" : "text-heading"}>{r.value}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <p className="mt-6 text-center text-label">{f.note}</p>
      </div>
    </section>
  );
}

/* ── 4. Trust strip ───────────────────────────────────────────────────────── */

export function LandingTrust() {
  const t = LANDING.trust;
  return (
    <section className="mk-section bg-mk-page">
      <div className="mk-container">
        <h2 className="mk-display-md mx-auto max-w-2xl text-center text-foreground">{t.title}</h2>
        <ul className="mt-12 grid gap-8 md:grid-cols-3">
          {t.items.map(({ icon: Icon, text }) => (
            <li key={text} className="flex items-center gap-5">
              <span className="flex h-24 w-24 shrink-0 items-center justify-center rounded-full bg-primary-surface text-foreground">
                <Icon className="h-9 w-9" />
              </span>
              <span className="text-heading text-foreground">{text}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/* ── 5. Use cases ─────────────────────────────────────────────────────────── */

function RingTile({ tone, icon: Icon }: { tone: Tone; icon: React.ComponentType<{ className?: string }> }) {
  const t = TONE[tone];
  return (
    <div className={`mk-tile ${t.bg}`} aria-hidden>
      <div className={`mk-ring h-[110%] w-[110%] ${t.ring[0]}`} />
      <div className={`mk-ring h-[78%] w-[78%] ${t.ring[1]}`} />
      <div className={`mk-ring flex h-[46%] w-[46%] items-center justify-center ${t.ring[2]}`}>
        <Icon className={`h-1/2 w-1/2 ${tone === "soft" ? "text-primary" : t.icon}`} />
      </div>
    </div>
  );
}

export function LandingUseCases() {
  const u = LANDING.useCases;
  return (
    <section className="mk-section bg-mk-page pt-0">
      <div className="mk-container text-center">
        <h2 className="mk-display-lg uppercase text-foreground"><Display lines={u.title} /></h2>
        <p className="mk-lede mx-auto mt-5 max-w-xl text-muted-foreground">{u.lede}</p>
      </div>
      <div className="mk-container mt-12">
        <div className="mk-scroll-x pb-2">
          {u.items.map((it) => (
            <article key={it.id} className="w-[78%] sm:w-[46%] lg:w-[calc(25%-15px)]">
              <RingTile tone={it.tone} icon={it.icon} />
              <h3 className="mt-6 text-title text-foreground">{it.title}</h3>
              <p className="mt-3 text-body text-muted-foreground">{it.body}</p>
            </article>
          ))}
        </div>
        <div className="mt-10 text-center">
          <Link href={u.cta.href} className="mk-pill mk-pill-lg bg-primary-fill text-primary-foreground hover:bg-primary-hover">{u.cta.label}</Link>
        </div>
      </div>
    </section>
  );
}

/* ── 6. Safe at every step ────────────────────────────────────────────────── */

export function LandingSafety() {
  const s = LANDING.safety;
  return (
    <section id="security" className="mk-section scroll-mt-16 bg-mk-page pt-0">
      <div className="mk-container">
        <h2 className="mk-display-lg text-center uppercase text-foreground"><Display lines={s.title} /></h2>
        <div className="mt-12 grid gap-6 md:grid-cols-3">
          {s.items.map((it) => (
            <article key={it.id}>
              <RingTile tone={it.tone} icon={it.icon} />
              <h3 className="mt-6 text-title text-foreground">{it.title}</h3>
              <p className="mt-3 text-body text-muted-foreground">{it.body}</p>
            </article>
          ))}
        </div>
        <div className="mt-10 text-center">
          <TextLink href={s.link.href} className="text-foreground">{s.link.label} <ArrowRight className="h-4 w-4" /></TextLink>
        </div>
      </div>
    </section>
  );
}

/* ── 7. The app ───────────────────────────────────────────────────────────── */

export function LandingApp() {
  const a = LANDING.app;
  return (
    <section className="mk-section overflow-hidden bg-mk-page pt-0">
      <div className="mk-container grid items-center gap-12 lg:grid-cols-[0.9fr_1.1fr]">
        <div>
          <h2 className="mk-display-xl text-foreground"><Display lines={a.title} /></h2>
          <p className="mk-lede mt-6 max-w-md text-muted-foreground">{a.lede}</p>
        </div>
        <div className="mk-scroll-x -mr-[var(--mk-gutter)] pr-[var(--mk-gutter)] pb-2">
          {a.screens.map((s, i) => (
            <figure key={s.id} className={`mk-panel flex w-[19.5rem] flex-col items-center gap-5 px-6 pb-6 pt-8 ${i % 2 === 0 ? "bg-mk-hero" : "bg-mk-ink"}`}>
              <ProductScreen id={s.id} label={s.caption} />
              <figcaption className={`text-center text-body-strong ${i % 2 === 0 ? "text-mk-hero-ink" : "text-mk-on-ink"}`}>{s.caption}</figcaption>
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ── 8. Mission ───────────────────────────────────────────────────────────── */

export function LandingMission() {
  const m = LANDING.mission;
  return (
    <section className="bg-mk-page px-3 sm:px-5">
      <div className="mk-panel mx-auto max-w-screen-2xl bg-mk-hero px-6 py-16 text-center text-mk-hero-ink sm:py-24">
        <h2 className="mk-display-xl mx-auto max-w-4xl"><Display lines={m.title} /></h2>
        <p className="mk-lede mx-auto mt-6 max-w-2xl font-semibold">{m.lede}</p>
        <Link href={m.cta.href} className="mk-pill mk-pill-lg mt-9 bg-mk-ink text-mk-on-ink hover:bg-foreground/90">{m.cta.label}</Link>
      </div>
    </section>
  );
}

/* ── 9. Everywhere you go ─────────────────────────────────────────────────── */

export function LandingEverywhere() {
  const e = LANDING.everywhere;
  return (
    <section className="mt-16 bg-mk-ink py-16 sm:mt-24 sm:py-24">
      <div className="mk-container">
        <div className="mk-panel bg-mk-page px-6 py-14 text-center sm:py-20">
          <h2 className="mk-display-lg uppercase text-foreground"><Display lines={e.title} /></h2>
          <p className="mk-lede mx-auto mt-5 max-w-xl text-muted-foreground">{e.lede}</p>
          <div className="mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link href={e.primary.href} className="mk-pill mk-pill-lg w-full bg-primary-fill text-primary-foreground hover:bg-primary-hover sm:w-auto" data-testid="button-cta-getstarted">
              {e.primary.label} <ArrowRight className="h-5 w-5" />
            </Link>
            <Link href={e.secondary.href} className="mk-pill mk-pill-lg w-full border-2 border-mk-ink text-foreground hover:bg-mk-ink hover:text-mk-on-ink sm:w-auto">{e.secondary.label}</Link>
          </div>
          <ul className="mt-8 flex flex-wrap justify-center gap-x-6 gap-y-2 text-label font-semibold text-foreground">
            {["Every payment needs your PIN", "Fees shown upfront", "Help in the app"].map((x) => (
              <li key={x} className="flex items-center gap-1.5"><Check className="h-4 w-4 text-primary" strokeWidth={3} /> {x}</li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

/* ── 10. Footnotes ────────────────────────────────────────────────────────── */

export function LandingFootnotes() {
  return (
    <section className="bg-mk-subtle py-14">
      <div className="mk-container">
        <ol className="mk-panel space-y-4 bg-mk-page p-6 sm:p-10">
          {LANDING.footnotes.map((n, i) => (
            <li key={n} className="text-body text-muted-foreground">
              <span className="mr-2 font-bold text-foreground">{i + 1}</span>
              {n}
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
