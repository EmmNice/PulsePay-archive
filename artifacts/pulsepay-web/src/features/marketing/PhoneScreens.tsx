import type { ReactNode } from "react";
import { ArrowDownLeft, ArrowUpRight, Bell, ChevronLeft, Copy, Eye, Home, Layers, LayoutGrid, Lock, Plus, ReceiptText, Send, Snowflake } from "lucide-react";
import { formatNaira } from "@/lib/format";
import { MOCK, SCREEN_LABELS, type MockTransaction, type ScreenId } from "./content";
import { bankTransferFee, usePublicPricing } from "./pricing";

/**
 * Product visuals: the app's real screens, drawn with the app's own tokens and fed by the mock
 * data in content.ts. Rendered as markup rather than screenshots so they stay sharp at any size
 * and cannot drift from the brand.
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

function TabBar({ active }: { active: number }) {
  const icons = [Home, Send, ReceiptText, Layers, LayoutGrid];
  return (
    <div className="mt-auto grid grid-cols-5 border-t border-border bg-card px-1 pb-3 pt-2">
      {SCREEN_LABELS.tabs.map((label, i) => {
        const Icon = icons[i]!;
        const on = i === active;
        return (
          <div key={label} className={`flex flex-col items-center gap-0.5 ${on ? "text-primary" : "text-muted-foreground"}`}>
            <Icon className="h-3.5 w-3.5" strokeWidth={on ? 2.4 : 2} />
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
  return (
    <>
      <div className="flex items-center justify-between px-4 pb-3">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-full bg-primary-surface mk-screen-xs font-bold text-accent-foreground">
            {MOCK.customer.initials}
          </div>
          <p className="mk-screen-md font-semibold text-foreground">
            {L.greeting}, {MOCK.customer.firstName}
          </p>
        </div>
        <Bell className="h-4 w-4 text-foreground" />
      </div>
      <div className="mx-3 rounded-2xl bg-primary-fill p-3.5 text-primary-foreground">
        <div className="flex items-center justify-between">
          <p className="mk-screen-xs font-bold uppercase tracking-wider opacity-90">{L.balance}</p>
          <Eye className="h-3.5 w-3.5 opacity-90" />
        </div>
        <p className="mk-screen-xl mt-1 font-extrabold tabular-nums">{formatNaira(MOCK.balance)}</p>
        <p className="mk-screen-xs opacity-90">{L.wallet}</p>
        <div className="mt-2.5 flex items-center justify-between rounded-lg bg-primary-hover px-2.5 py-1.5">
          <div>
            <p className="mk-screen-xs opacity-80">{L.accountNumber}</p>
            <p className="mk-screen-sm font-bold tabular-nums tracking-wide">{MOCK.accountNumber}</p>
          </div>
          <Copy className="h-3.5 w-3.5 opacity-90" />
        </div>
        <div className="mt-2.5 grid grid-cols-2 gap-2">
          <div className="flex items-center justify-center gap-1 rounded-lg bg-primary-foreground py-1.5 mk-screen-sm font-bold text-primary-fill">
            <Plus className="h-3 w-3" /> {L.add}
          </div>
          <div className="flex items-center justify-center gap-1 rounded-lg bg-primary-active py-1.5 mk-screen-sm font-bold">
            <ArrowUpRight className="h-3 w-3" /> {L.send}
          </div>
        </div>
      </div>
      <div className="mt-3 flex items-center justify-between px-4">
        <p className="mk-screen-md font-bold text-foreground">{L.recent}</p>
        <p className="mk-screen-xs font-semibold text-primary">{L.seeAll}</p>
      </div>
      <div className="mx-3 mt-1.5 rounded-xl bg-card px-3 py-0.5">
        {MOCK.transactions.slice(0, 4).map((tx) => (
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
  const actions: Array<[typeof Snowflake, string]> = [
    [Snowflake, L.freeze],
    [Eye, L.details],
    [ArrowDownLeft, L.topUp],
  ];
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
        <div>
          <p className="mk-screen-xs text-mk-on-ink-muted">{c.label}</p>
          <p className="mk-screen-xl font-extrabold tabular-nums">{c.balance}</p>
        </div>
        <p className="mk-screen-md font-semibold tabular-nums tracking-widest">•••• •••• •••• {c.last4}</p>
      </div>
      <div className="mx-3 mt-3 grid grid-cols-3 gap-2">
        {actions.map(([Icon, label]) => (
          <div key={label} className="flex flex-col items-center gap-1 rounded-xl bg-card py-2.5">
            <Icon className="h-4 w-4 text-primary" />
            <span className="mk-screen-xs font-semibold text-foreground">{label}</span>
          </div>
        ))}
      </div>
      <div className="mx-3 mt-3 rounded-xl bg-card px-3 py-0.5">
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

const SCREENS: Record<ScreenId, () => ReactNode> = {
  home: HomeScreen,
  pay: PayScreen,
  activity: ActivityScreen,
  cards: CardsScreen,
};

export function ProductScreen({ id, label }: { id: ScreenId; label: string }) {
  const Screen = SCREENS[id];
  return (
    <PhoneFrame label={label}>
      <Screen />
    </PhoneFrame>
  );
}
