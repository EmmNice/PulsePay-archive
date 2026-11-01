import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { ArrowRight, ArrowUpRight } from "lucide-react";

import { FinMark } from "@/components/brand/AssistMark";
import { formatNaira } from "@/lib/format";
import { LANDING_FIN, type FinSample } from "./content";

/**
 * The Fin showcase: a dedicated, dark section that presents PulsePay's financial assistant.
 *
 * Copy and the demo's sample figures live in content.ts (LANDING_FIN). Everything here is layout,
 * the animated voice orb, and a browser-only demo whose answers are COMPUTED from the sample data
 * so the figures on screen always agree. No network call is made; nothing claims a capability Fin
 * does not have (Fin reads and explains money, it does not move it).
 */

type Block =
  | { kind: "text"; text: string }
  | { kind: "rows"; rows: Array<{ label: string; amount: string }> }
  | { kind: "bullets"; items: string[] };

const naira = (n: number) => formatNaira(n);

/** Build Fin's reply for a demo question from the sample figures, so answers match what is shown. */
function answerFor(id: string, s: FinSample): Block[] {
  switch (id) {
    case "spending":
      return [
        { kind: "text", text: `You\u2019ve spent ${naira(s.spent)} this month. Here\u2019s where it went:` },
        { kind: "rows", rows: s.categories.map((c) => ({ label: c.label, amount: naira(c.amount) })) },
      ];
    case "afford": {
      const left = s.balance - s.affordCheck;
      return [
        {
          kind: "text",
          text: `Yes, comfortably. You have ${naira(s.balance)}, and ${naira(s.affordCheck)} leaves ${naira(left)} \u2014 still above the ${naira(s.setAside)} you keep aside for rent.`,
        },
      ];
    }
    case "bills": {
      const total = s.bills.reduce((sum, b) => sum + b.amount, 0);
      return [
        { kind: "text", text: `You have ${s.bills.length} bills coming up, ${naira(total)} in total:` },
        { kind: "bullets", items: s.bills.map((b) => `${b.label} \u2014 ${naira(b.amount)}, due ${b.due}`) },
      ];
    }
    case "health": {
      const diff = s.spent - s.lastMonthOut;
      const pct = Math.round((Math.abs(diff) / s.lastMonthOut) * 100);
      const dir = diff >= 0 ? "more" : "less";
      return [
        {
          kind: "text",
          text: `You\u2019ve spent ${naira(s.spent)} so far, about ${pct}% ${dir} than this time last month. Your balance is ${naira(s.balance)}, and after your bills and the ${naira(s.setAside)} you set aside, ${naira(s.safeToSpend)} is comfortable to spend before ${s.paydayLabel}.`,
        },
      ];
    }
    case "cutback": {
      const [top, next] = s.categories;
      return [
        {
          kind: "text",
          text: `Your biggest area this month is ${top.label} at ${naira(top.amount)}, with ${next.label} next at ${naira(next.amount)}. Trimming either would free up the most, the quickest.`,
        },
      ];
    }
    case "pidgin":
      // The worked Pidgin example from Fin's own prompt, templated onto the sample figures.
      return [
        {
          kind: "text",
          text: `You fit spend ${naira(s.safeToSpend)} till ${s.paydayLabel}, that na about ${naira(s.perDay)} every day. I don already remove your bills and the ${naira(s.setAside)} wey you keep aside for rent.`,
        },
      ];
    default:
      return [{ kind: "text", text: "" }];
  }
}

/** Plain text of a reply, for the screen-reader live region. */
function blocksToText(blocks: Block[]): string {
  return blocks
    .map((b) =>
      b.kind === "text"
        ? b.text
        : b.kind === "rows"
          ? b.rows.map((r) => `${r.label}: ${r.amount}`).join(". ")
          : b.items.join(". "),
    )
    .join(" ");
}

function ReplyBlocks({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((block, i) => {
        if (block.kind === "rows") {
          return (
            <div key={i} className="my-1.5 divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70">
              {block.rows.map((r, ri) => (
                <div key={ri} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                  <span className="min-w-0 truncate text-muted-foreground">{r.label}</span>
                  <span className="shrink-0 font-semibold tabular-nums text-foreground">{r.amount}</span>
                </div>
              ))}
            </div>
          );
        }
        if (block.kind === "bullets") {
          return (
            <ul key={i} className="my-1 space-y-1">
              {block.items.map((item, ii) => (
                <li key={ii} className="flex gap-1.5">
                  <span className="mt-[0.4rem] h-1 w-1 shrink-0 rounded-full bg-current opacity-40" />
                  <span className="min-w-0">{item}</span>
                </li>
              ))}
            </ul>
          );
        }
        return (
          <p key={i} className={i > 0 ? "mt-1.5" : undefined}>
            {block.text}
          </p>
        );
      })}
    </>
  );
}

/** The animated voice orb: pulsing rings around a brand-coloured core with a little waveform. */
function VoiceOrb() {
  return (
    <div className="mk-orb mx-auto" aria-hidden="true">
      <span className="mk-orb__ring" />
      <span className="mk-orb__ring mk-orb__ring--2" />
      <div className="mk-orb__core">
        <div className="mk-wave">
          {[0, 1, 2, 3, 4].map((i) => (
            <span key={i} style={{ animationDelay: `${i * 0.12}s` }} />
          ))}
        </div>
      </div>
    </div>
  );
}

function DemoPhone({
  question,
  blocks,
  thinking,
  thinkingLabel,
  summary,
}: {
  question: string;
  blocks: Block[];
  thinking: boolean;
  thinkingLabel: string;
  summary: FinSample;
}) {
  const diff = summary.spent - summary.lastMonthOut;
  const pct = Math.round((Math.abs(diff) / summary.lastMonthOut) * 100);
  const trendLabel = `${diff >= 0 ? "\u2191" : "\u2193"} ${pct}%`;
  return (
    <div className="mx-auto w-full max-w-[16.5rem]">
      <div className="relative overflow-hidden rounded-[2rem] border-[6px] border-mk-ink bg-background shadow-e3 ring-1 ring-mk-on-ink/10">
        <span className="absolute left-1/2 top-2 z-10 h-1.5 w-14 -translate-x-1/2 rounded-full bg-mk-ink/80" aria-hidden />
        <div className="flex flex-col pb-3 pt-7">
          {/* Chrome is decorative; the conversation below is the accessible part. */}
          <div aria-hidden>
            <div className="flex items-center gap-1.5 px-3 pb-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-primary-surface text-primary">
                <FinMark size={16} variant="line" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="mk-screen-sm font-bold leading-tight text-foreground">Fin</p>
                <p className="mk-screen-xs text-muted-foreground">Your financial assistant</p>
              </div>
            </div>
            <div className="mx-3 grid grid-cols-3 rounded-xl border border-border bg-card px-2.5 py-1.5">
              <div className="min-w-0">
                <p className="mk-screen-xs uppercase tracking-wider text-muted-foreground">Balance</p>
                <p className="mk-screen-sm font-bold tabular-nums text-foreground">{formatNaira(summary.balance, { kobo: false })}</p>
              </div>
              <div className="min-w-0 border-l border-border pl-2">
                <p className="mk-screen-xs uppercase tracking-wider text-muted-foreground">Spent</p>
                <p className="mk-screen-sm font-bold tabular-nums text-foreground">{formatNaira(summary.spent, { kobo: false })}</p>
              </div>
              <div className="min-w-0 border-l border-border pl-2">
                <p className="mk-screen-xs uppercase tracking-wider text-muted-foreground">vs last mo.</p>
                <p className="mk-screen-sm font-bold tabular-nums text-warning">{trendLabel}</p>
              </div>
            </div>
          </div>

          {/* The live conversation. */}
          <div
            className="mt-2 flex min-h-[9.5rem] flex-col justify-end gap-2 px-3"
            role="log"
            aria-live="polite"
            aria-atomic="true"
            aria-label="Fin demonstration conversation"
          >
            <div className="flex w-full justify-end">
              <div className="max-w-[82%] rounded-xl rounded-br-sm bg-primary-fill px-2.5 py-1.5 mk-screen-sm leading-relaxed text-primary-foreground">
                {question}
              </div>
            </div>

            <div className="flex w-full justify-start gap-1.5">
              <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary-surface text-primary">
                <FinMark size={12} variant="line" />
              </div>
              <div className="max-w-[82%] rounded-xl rounded-bl-sm border border-border bg-card px-2.5 py-1.5 mk-screen-sm leading-relaxed text-foreground">
                {thinking ? (
                  <span className="flex items-center gap-1.5">
                    <span className="flex items-center gap-0.5" aria-hidden>
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-primary/70 [animation-delay:0ms]" />
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-primary/70 [animation-delay:150ms]" />
                      <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-primary/70 [animation-delay:300ms]" />
                    </span>
                    <span className="mk-screen-xs text-muted-foreground">{thinkingLabel}</span>
                  </span>
                ) : (
                  <ReplyBlocks blocks={blocks} />
                )}
              </div>
            </div>
          </div>

          {/* Composer, decorative. */}
          <div className="mx-3 mt-3 flex items-center gap-1.5" aria-hidden>
            <div className="flex h-8 flex-1 items-center rounded-xl border border-border bg-card px-2.5">
              <span className="mk-screen-xs text-muted-foreground">Ask about your finances&hellip;</span>
            </div>
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-fill text-primary-foreground">
              <ArrowUpRight className="h-3.5 w-3.5" />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

export function LandingFin() {
  const f = LANDING_FIN;
  const s = f.demo.sample;
  const prompts = f.demo.prompts;

  const [activeId, setActiveId] = useState(prompts[0].id);
  const [thinking, setThinking] = useState(false);
  const firstRender = useRef(true);

  const active = useMemo(() => prompts.find((p) => p.id === activeId) ?? prompts[0], [activeId, prompts]);
  const blocks = useMemo(() => answerFor(active.id, s), [active.id, s]);

  // A short "reading your transactions" beat before the answer appears, like the real screen.
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    setThinking(true);
    const t = setTimeout(() => setThinking(false), 650);
    return () => clearTimeout(t);
  }, [activeId]);

  return (
    <section id="fin" aria-labelledby="fin-title" className="mk-section scroll-mt-16 bg-mk-ink text-mk-on-ink">
      <div className="mk-container">
        {/* Header */}
        <div className="mx-auto max-w-3xl text-center">
          <p className="mk-eyebrow text-primary">{f.eyebrow}</p>
          <div className="mt-6">
            <VoiceOrb />
          </div>
          <h2 id="fin-title" className="mk-display-xl mt-8">
            {f.headline.map((line) => (
              <span key={line} className="block">
                {line}
              </span>
            ))}
          </h2>
          <p className="mk-lede mx-auto mt-5 max-w-2xl text-mk-on-ink-muted">{f.lede}</p>
        </div>

        {/* What Fin can do */}
        <ul className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {f.capabilities.map(({ icon: Icon, title, body }) => (
            <li key={title} className="rounded-2xl border border-mk-on-ink/10 bg-mk-on-ink/[0.04] p-5">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary-surface text-primary">
                <Icon className="h-5 w-5" />
              </span>
              <h3 className="mt-4 text-body-strong text-mk-on-ink">{title}</h3>
              <p className="mt-1.5 text-body text-mk-on-ink-muted">{body}</p>
            </li>
          ))}
        </ul>

        {/* Voice + interactive demo */}
        <div className="mt-16 grid gap-10 lg:grid-cols-2 lg:items-center">
          <div>
            <p className="mk-eyebrow text-primary">{f.voice.eyebrow}</p>
            <h3 className="mk-display-md mt-3 text-mk-on-ink">{f.voice.title}</h3>
            <p className="mk-lede mt-4 max-w-md text-mk-on-ink-muted">{f.voice.body}</p>
            <ul className="mt-6 space-y-3">
              {f.voice.points.map(({ icon: Icon, text }) => (
                <li key={text} className="flex items-center gap-3 text-body-strong text-mk-on-ink">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-surface text-primary">
                    <Icon className="h-4 w-4" />
                  </span>
                  {text}
                </li>
              ))}
            </ul>

            {/* The interactive demo controls */}
            <div className="mt-8">
              <h3 className="text-title text-mk-on-ink">{f.demo.title}</h3>
              <p className="mt-2 max-w-md text-body text-mk-on-ink-muted">{f.demo.body}</p>
              <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Sample questions for Fin">
                {prompts.map((p) => {
                  const on = p.id === active.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setActiveId(p.id)}
                      aria-pressed={on}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-label font-semibold transition-colors ${
                        on
                          ? "border-primary bg-primary-fill text-primary-foreground"
                          : "border-mk-on-ink/15 bg-mk-on-ink/[0.04] text-mk-on-ink hover:border-primary/50 hover:bg-mk-on-ink/[0.08]"
                      }`}
                    >
                      {p.question}
                      {p.lang === "pidgin" ? (
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-micro font-bold uppercase tracking-wide ${
                            on ? "bg-primary-foreground/20 text-primary-foreground" : "bg-primary-surface text-primary"
                          }`}
                        >
                          Pidgin
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              <p className="mt-3 text-caption text-mk-on-ink-muted">{f.demo.disclaimer}</p>
            </div>
          </div>

          {/* The phone */}
          <div className="flex justify-center">
            <DemoPhone
              question={active.question}
              blocks={blocks}
              thinking={thinking}
              thinkingLabel={f.demo.thinking}
              summary={s}
            />
          </div>
        </div>

        {/* Closing CTA */}
        <div className="mk-panel mt-16 bg-mk-on-ink/[0.05] px-6 py-12 text-center sm:py-14">
          <h3 className="mk-display-md mx-auto max-w-2xl text-mk-on-ink">{f.cta.title}</h3>
          <p className="mk-lede mx-auto mt-4 max-w-xl text-mk-on-ink-muted">{f.cta.body}</p>
          <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link
              href={f.cta.primary.href}
              className="mk-pill mk-pill-lg w-full bg-primary-fill text-primary-foreground hover:bg-primary-hover sm:w-auto"
              data-testid="button-fin-signup"
            >
              {f.cta.primary.label} <ArrowRight className="h-5 w-5" />
            </Link>
            <Link
              href={f.cta.secondary.href}
              className="mk-pill mk-pill-lg w-full border-2 border-mk-on-ink/20 text-mk-on-ink hover:bg-mk-on-ink/10 sm:w-auto"
            >
              {f.cta.secondary.label}
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
