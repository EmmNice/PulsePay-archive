import type { ReactNode } from "react";
import {
  Banknote,
  Bell,
  ChevronLeft,
  Copy,
  CreditCard,
  Eye,
  Headphones,
  History,
  Home,
  LayoutGrid,
  Lock,
  Mic,
  MoreHorizontal,
  Plus,
  Repeat,
  Search,
  Send,
  Settings,
  Smartphone,
  Wifi,
  Zap,
} from "lucide-react";
import { FinMark } from "@/components/brand/AssistMark";
import { formatNaira } from "@/lib/format";
import { MOCK, SCREEN_LABELS, type MockTransaction, type ScreenId } from "./content";
import { bankTransferFee, usePublicPricing } from "./pricing";

/**
 * Product visuals: the app's real screens, drawn with the app's own tokens and fed by the mock
 * data in content.ts. Rendered as markup rather than screenshots so they stay sharp at any size
 * and cannot drift from the brand. The layouts mirror the real screens (the five-tab bar, the
 * balance that sits on the background, the Cards and Fin screens) so the marketing site shows the
 * app as it actually is.
 */

export function PhoneFrame({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="mk-device mx-auto" role="img" aria-label={label}>
      <div className="mk-device-screen">
        <div className="mk-device-notch" aria-hidden />
        <div className="flex h-full flex-col pt-9" aria-hidden>
          {children}
        </div>
      </div>
    </div>
  );
}

/** The real five-tab bar: Home, Money, Fin, Cards, Services. Fin uses its own brand glyph. */
function TabBar({ active }: { active: number }) {
  const icons = [Home, Banknote, null, CreditCard, LayoutGrid] as const;
  return (
    <div className="mt-auto grid grid-cols-5 border-t border-border bg-card px-1 pb-3 pt-2">
      {SCREEN_LABELS.tabs.map((label, i) => {
        const Icon = icons[i];
        const on = i === active;
        return (
          <div key={label} className={`flex flex-col items-center gap-0.5 ${on ? "text-primary" : "text-muted-foreground"}`}>
            {Icon ? (
              <Icon className="h-3.5 w-3.5" strokeWidth={on ? 2.4 : 2} />
            ) : (
              <FinMark size={14} variant={on ? "fill" : "line"} />
            )}
            <span className="mk-screen-xs font-semibold">{label}</span>
          </div>
        );
      })}
    </div>
  );
}

function TxRow({ tx }: { tx: MockTransaction }) {
  const Icon = tx.icon;
  const credit = tx.direction === "in";
  return (
    <div className="flex items-center gap-2.5 py-2">
      <div className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${credit ? "bg-money-in-surface text-money-in" : "bg-muted text-foreground"}`}>
        <Icon className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="mk-screen-sm truncate font-semibold text-foreground">{tx.title}</p>
        <p className="mk-screen-xs truncate text-muted-foreground">{tx.subtitle}</p>
      </div>
      <p className={`mk-screen-sm shrink-0 font-bold tabular-nums ${credit ? "text-money-in" : "text-foreground"}`}>
        {credit ? "+" : "\u2212"}
        {formatNaira(tx.amount, { kobo: false })}
      </p>
    </div>
  );
}

function HomeScreen() {
  const L = SCREEN_LABELS.home;
  const actionIcons = [Repeat, Smartphone, Wifi, Zap];
  return (
    <>
      {/* Header: avatar, search, alerts and help — the real home header. */}
      <div className="flex items-center gap-1.5 px-3 pb-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-surface mk-screen-xs font-bold text-accent-foreground">
          {MOCK.customer.initials}
        </div>
        <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border bg-card px-2">
          <Search className="h-3 w-3 text-muted-foreground" />
          <span className="mk-screen-xs text-muted-foreground">{L.search}</span>
        </div>
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card">
          <Bell className="h-3.5 w-3.5 text-foreground" />
        </div>
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card">
          <Headphones className="h-3.5 w-3.5 text-foreground" />
        </div>
      </div>

      {/* Balance on the screen background (no coloured card), account line and eye toggle. */}
      <div className="flex flex-col items-center gap-1.5 px-4 pt-1">
        <div className="flex items-center gap-1.5">
          <span className="mk-screen-sm text-muted-foreground">{L.account}&nbsp;&middot;</span>
          <span className="mk-screen-sm font-bold tabular-nums tracking-wide text-foreground">{MOCK.accountNumber}</span>
          <span className="flex h-4 w-4 items-center justify-center rounded bg-accent text-accent-foreground">
            <Copy className="h-2.5 w-2.5" />
          </span>
        </div>
        <div className="flex items-center gap-2">
          <p className="mk-screen-xl font-extrabold tabular-nums text-foreground">{formatNaira(MOCK.balance)}</p>
          <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-border bg-card text-foreground">
            <Eye className="h-3.5 w-3.5" />
          </span>
        </div>
        <p className="mk-screen-xs text-muted-foreground">{L.lastUpdated}</p>
      </div>

      {/* Quick Access: the first four tiles, exactly as the app shows them. */}
      <div className="mt-3 flex items-center justify-between px-4">
        <p className="mk-screen-md font-semibold text-foreground">{L.quickAccess}</p>
        <p className="mk-screen-xs font-bold text-foreground">{L.seeAll}</p>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-1.5 px-3">
        {L.actions.map((label, i) => {
          const Icon = actionIcons[i]!;
          return (
            <div key={label} className="flex aspect-[1.05] flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card">
              <Icon className="h-4 w-4 text-foreground" />
              <span className="mk-screen-xs font-medium text-foreground">{label}</span>
            </div>
          );
        })}
      </div>

      {/* Recent transactions. */}
      <div className="mt-4 flex items-center justify-between px-4">
        <p className="mk-screen-md font-semibold text-foreground">{L.transactions}</p>
        <p className="mk-screen-xs font-bold text-foreground">{L.viewAll}</p>
      </div>
      <div className="mx-3 mt-1.5 rounded-xl border border-border bg-card px-3 py-0.5">
        {MOCK.transactions.slice(0, 3).map((tx) => (
          <TxRow key={tx.title + tx.subtitle} tx={tx} />
        ))}
      </div>
      <TabBar active={0} />
    </>
  );
}

function PayScreen() {
  const L = SCREEN_LABELS.pay;
  const t = MOCK.transfer;
  // The live fee for this amount, so the visual never shows a price the app would not charge.
  const { data } = usePublicPricing();
  const fee = data ? bankTransferFee(data, t.amount) : null;
  const rows: Array<[string, string]> = [
    [L.to, t.recipient],
    [L.bank, t.bank],
    [L.account, t.account],
    [L.note, t.note],
    [L.fee, fee === null ? "\u2014" : formatNaira(fee)],
  ];
  return (
    <>
      <div className="flex items-center gap-2 px-4 pb-3">
        <ChevronLeft className="h-4 w-4 text-foreground" />
        <p className="mk-screen-md font-bold text-foreground">{L.title}</p>
      </div>
      <div className="px-4 pb-3 text-center">
        <p className="mk-screen-xs font-semibold uppercase tracking-wider text-muted-foreground">{L.amount}</p>
        <p className="mk-screen-xl font-extrabold tabular-nums text-foreground">{formatNaira(t.amount)}</p>
      </div>
      <div className="mx-3 rounded-xl bg-card px-3 py-1">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-center justify-between border-b border-border py-2 last:border-0">
            <span className="mk-screen-sm text-muted-foreground">{k}</span>
            <span className="mk-screen-sm font-semibold text-foreground">{v}</span>
          </div>
        ))}
      </div>
      <div className="mx-3 mt-2 flex items-center justify-between rounded-xl bg-primary-surface px-3 py-2">
        <span className="mk-screen-sm font-bold text-foreground">{L.total}</span>
        <span className="mk-screen-md font-extrabold tabular-nums text-foreground">{formatNaira(t.amount + (fee ?? 0))}</span>
      </div>
      <div className="mx-3 mt-auto mb-4 flex items-center justify-center gap-1.5 rounded-xl bg-primary-fill py-2.5 mk-screen-md font-bold text-primary-foreground">
        <Lock className="h-3.5 w-3.5" /> {L.confirm}
      </div>
    </>
  );
}

function ActivityScreen() {
  const L = SCREEN_LABELS.activity;
  return (
    <>
      <div className="px-4 pb-2">
        <p className="mk-screen-lg font-extrabold text-foreground">{L.title}</p>
      </div>
      <div className="flex gap-1.5 overflow-hidden px-3 pb-2">
        {L.filters.map((f, i) => (
          <span
            key={f}
            className={`shrink-0 rounded-full px-2.5 py-1 mk-screen-xs font-semibold ${i === 0 ? "bg-foreground text-background" : "bg-card text-muted-foreground"}`}
          >
            {f}
          </span>
        ))}
      </div>
      <div className="mx-3 rounded-xl bg-card px-3 py-0.5">
        {MOCK.transactions.map((tx) => (
          <TxRow key={tx.title + tx.subtitle} tx={tx} />
        ))}
      </div>
      <TabBar active={0} />
    </>
  );
}

function CardsScreen() {
  const L = SCREEN_LABELS.cards;
  const c = MOCK.card;
  const actionIcons = [Plus, Eye, Settings, MoreHorizontal];
  return (
    <>
      <div className="px-4 pb-3">
        <p className="mk-screen-lg font-extrabold text-foreground">{L.title}</p>
      </div>
      <div className="mx-3 flex aspect-[1.586] flex-col justify-between rounded-2xl bg-mk-ink p-3.5 text-mk-on-ink">
        <div className="flex items-center justify-between">
          <p className="mk-screen-sm font-bold">PulsePay</p>
          <p className="mk-screen-xs text-mk-on-ink-muted">{c.network}</p>
        </div>
        <p className="mk-screen-md font-semibold tabular-nums tracking-widest">&bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull; {c.last4}</p>
        <p className="mk-screen-xs text-mk-on-ink-muted">{c.label}</p>
      </div>
      {/* Available balance, centred under the card as the app shows it. */}
      <div className="mt-3 flex flex-col items-center gap-0.5">
        <p className="mk-screen-xs text-muted-foreground">{L.available}</p>
        <p className="mk-screen-lg font-extrabold tabular-nums text-foreground">{c.balance}</p>
      </div>
      {/* Four round actions; Add Money is the filled, primary one. */}
      <div className="mt-3 flex items-start justify-around px-3">
        {L.actions.map((label, i) => {
          const Icon = actionIcons[i]!;
          const filled = i === 0;
          return (
            <div key={label} className="flex flex-col items-center gap-1.5">
              <span
                className={`flex h-9 w-9 items-center justify-center rounded-full border ${
                  filled ? "border-primary bg-primary-fill text-primary-foreground" : "border-border bg-card text-foreground"
                }`}
              >
                <Icon className="h-4 w-4" />
              </span>
              <span className="mk-screen-xs font-semibold text-foreground">{label}</span>
            </div>
          );
        })}
      </div>
      <div className="mx-3 mt-4 flex items-center justify-between">
        <p className="mk-screen-md font-bold text-foreground">{L.recent}</p>
        <p className="mk-screen-xs font-semibold text-primary">{L.seeAll}</p>
      </div>
      <div className="mx-3 mt-1.5 rounded-xl border border-border bg-card px-3 py-0.5">
        {MOCK.transactions
          .filter((t) => t.title === "Card top-up")
          .map((tx) => (
            <TxRow key={tx.title} tx={tx} />
          ))}
      </div>
      <TabBar active={3} />
    </>
  );
}

/** A single Fin chat bubble, matching the app: user right in the brand fill, Fin left on a card. */
function FinBubble({ role, text }: { role: "user" | "assistant"; text: string }) {
  const user = role === "user";
  return (
    <div className={`flex w-full gap-1.5 ${user ? "justify-end" : "justify-start"}`}>
      {!user && (
        <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary-surface text-primary">
          <FinMark size={12} variant="line" />
        </div>
      )}
      <div
        className={`max-w-[82%] px-2.5 py-1.5 mk-screen-sm leading-relaxed ${
          user
            ? "rounded-xl rounded-br-sm bg-primary-fill text-primary-foreground"
            : "rounded-xl rounded-bl-sm border border-border bg-card text-foreground"
        }`}
      >
        {text}
      </div>
    </div>
  );
}

function FinScreen() {
  const f = MOCK.fin;
  return (
    <>
      {/* Header: Fin's glyph, name and role, with the conversation-history control. */}
      <div className="flex items-center gap-1.5 px-3 pb-2.5">
        <ChevronLeft className="h-4 w-4 shrink-0 text-foreground" />
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-primary-surface text-primary">
          <FinMark size={16} variant="line" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="mk-screen-sm font-bold leading-tight text-foreground">Fin</p>
          <p className="mk-screen-xs text-muted-foreground">Your financial assistant</p>
        </div>
        <History className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      </div>

      {/* Summary bar: balance, spent this month, and the trend vs last month. */}
      <div className="mx-3 grid grid-cols-3 rounded-xl border border-border bg-card px-2.5 py-1.5">
        <div className="min-w-0">
          <p className="mk-screen-xs uppercase tracking-wider text-muted-foreground">Balance</p>
          <p className="mk-screen-sm font-bold tabular-nums text-foreground">{formatNaira(MOCK.balance, { kobo: false })}</p>
        </div>
        <div className="min-w-0 border-l border-border pl-2">
          <p className="mk-screen-xs uppercase tracking-wider text-muted-foreground">Spent</p>
          <p className="mk-screen-sm font-bold tabular-nums text-foreground">{formatNaira(f.spent, { kobo: false })}</p>
        </div>
        <div className="min-w-0 border-l border-border pl-2">
          <p className="mk-screen-xs uppercase tracking-wider text-muted-foreground">vs last mo.</p>
          <p className="mk-screen-sm font-bold tabular-nums text-warning">{f.trend}</p>
        </div>
      </div>

      {/* The conversation. */}
      <div className="mt-3 flex flex-1 flex-col gap-2 px-3">
        {f.messages.map((m, i) => (
          <FinBubble key={i} role={m.role} text={m.text} />
        ))}
      </div>

      {/* Composer with the mic, matching the real screen's voice-or-type input. */}
      <div className="mx-3 mb-4 mt-2 flex items-center gap-1.5">
        <div className="flex h-8 flex-1 items-center rounded-xl border border-border bg-card px-2.5">
          <span className="mk-screen-xs text-muted-foreground">Ask about your finances&hellip;</span>
        </div>
        <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-border bg-card text-foreground">
          <Mic className="h-3.5 w-3.5" />
        </span>
        <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-fill text-primary-foreground">
          <Send className="h-3.5 w-3.5" />
        </span>
      </div>
    </>
  );
}

const SCREENS: Record<ScreenId, () => ReactNode> = {
  home: HomeScreen,
  pay: PayScreen,
  activity: ActivityScreen,
  cards: CardsScreen,
  fin: FinScreen,
};

export function ProductScreen({ id, label }: { id: ScreenId; label: string }) {
  const Screen = SCREENS[id];
  return (
    <PhoneFrame label={label}>
      <Screen />
    </PhoneFrame>
  );
}
