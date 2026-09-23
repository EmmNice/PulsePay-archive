import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { AlertTriangle, Loader2, Power, ShieldAlert } from "lucide-react";

/**
 * Kill Switches — the operator controls for turning parts of PulsePay off.
 *
 * ## Why this file exists
 *
 * The tab was a shell. `Admin.tsx` declared `"controls"` in its tab union, listed it in the
 * System group as "Kill Switches", gated it to super-admins, fired `GET /api/admin/controls`
 * when it opened and defined a mutation for `PATCH /api/admin/controls/:key` — and rendered
 * **no JSX at all**. So the request was made on every visit and the answer thrown away, and the
 * tab showed an empty page. The backend has been complete the whole time: key-validated,
 * type-validated, super-admin-only and audited.
 *
 * That is worse than a missing feature. These switches are what you reach for when something is
 * actively going wrong — a provider outage, a fraud wave, a bad deploy — and discovering they
 * have no UI is a discovery made at the worst possible moment.
 *
 * ## Why every control shows its DEFAULT
 *
 * `GET /api/admin/controls` returns rows from `bank_controls`, and a key that has never been
 * written has no row. Rendering a missing boolean as "off" would be a lie in the most dangerous
 * direction: `transfers_enabled` defaults to TRUE, so an unseeded key would display as
 * "transfers disabled" while transfers ran normally. Each control therefore carries its
 * server-side default here, and an unset key renders that value marked "default".
 *
 * The defaults MUST stay in step with `DEFAULTS` in api-server/src/controls.ts. They are
 * duplicated because the API does not expose them; a test asserts the two lists agree.
 *
 * ## Why the consequence is written next to each switch
 *
 * A toggle labelled `cable_enabled` tells an operator what it is called, not what happens. Each
 * one says which customer action stops working, because the cost of guessing here is either an
 * outage nobody intended or a hesitation during one that is real.
 */

type ControlType = "boolean" | "number" | "string";

interface ControlSpec {
  key: string;
  label: string;
  type: ControlType;
  /** Server-side default from api-server/src/controls.ts. */
  fallback: boolean | number | string;
  /** What actually happens. Written for somebody acting under pressure. */
  effect: string;
  /** Naira-denominated, so the input can show a ₦ and format the figure. */
  naira?: boolean;
  /** Turning this OFF (or ON, for maintenance_mode) stops customers doing something. */
  destructive?: boolean;
}

interface ControlGroup {
  title: string;
  blurb: string;
  tone?: "danger";
  items: ControlSpec[];
}

export const CONTROL_GROUPS: ControlGroup[] = [
  {
    title: "Service kill switches",
    blurb:
      "Turn a product off for every customer immediately. Use these during a provider outage or an active incident — they refuse the action at the API, so no money moves and nothing half-completes.",
    tone: "danger",
    items: [
      { key: "transfers_enabled", label: "Bank transfers", type: "boolean", fallback: true, destructive: true,
        effect: "Off: no customer can send money to a bank account. Incoming credits still land." },
      { key: "wallet_funding_enabled", label: "Add money", type: "boolean", fallback: true, destructive: true,
        effect: "Off: card funding and new deposits are refused. Existing balances are untouched." },
      { key: "airtime_enabled", label: "Airtime", type: "boolean", fallback: true, destructive: true,
        effect: "Off: airtime purchases are refused before any debit." },
      { key: "data_enabled", label: "Data bundles", type: "boolean", fallback: true, destructive: true,
        effect: "Off: data purchases are refused before any debit." },
      { key: "electricity_enabled", label: "Electricity", type: "boolean", fallback: true, destructive: true,
        effect: "Off: meter top-ups are refused. Use this if the biller is returning tokens late." },
      { key: "cable_enabled", label: "Cable TV", type: "boolean", fallback: true, destructive: true,
        effect: "Off: cable subscriptions are refused before any debit." },
      { key: "virtual_cards_enabled", label: "Virtual cards", type: "boolean", fallback: true, destructive: true,
        effect: "Off: no new cards can be created. Cards already issued keep working." },
      /*
       * The only switch in this panel that ships OFF, and the only one an operator should
       * not turn on to unblock a customer. Naira card funding never reached the issuer —
       * it debited the wallet and credited a figure the card provider does not hold — so
       * turning this on re-opens a defect that costs customers money. See
       * docs/incident-2026-09-09-ngn-card-unbacked-balance.md.
       */
      /*
       * Still defaults OFF, matching the server default. The funding path now genuinely calls
       * the card provider, but that has only been proven in the provider's sandbox — not yet
       * end-to-end through the deployed system. The operator who opens this is the one
       * accepting that risk, so the switch must not arrive already open.
       */
      { key: "ngn_card_money_movement_enabled", label: "Naira card top-ups and withdrawals", type: "boolean", fallback: false, destructive: true,
        effect: "OFF until naira card funding has been verified end-to-end on the deployed system. The funding path now does reach the card provider, but that has only been proven in the provider's sandbox. Cards stay viewable and can still be frozen." },
      /*
       * Ships OFF, and it must stay off until a real USD card has been added to Apple/Google Wallet
       * on a handset and confirmed to tokenise. The issuer says the USD BINs are tokenisation-ready,
       * but a provider's verbal "yes" is not a test — turning this on shows customers guidance for
       * adding the card, and if the card then will not tokenise the guidance leads to a dead end at
       * the wallet. Turning it off is harmless: it only hides the guidance, it strands nothing.
       */
      { key: "wallet_provisioning_enabled", label: "Add to Apple Pay / Google Pay guidance", type: "boolean", fallback: false, destructive: false,
        effect: "OFF until a real USD card has been confirmed to add to Apple/Google Wallet on a handset. On: eligible USD cards show step-by-step guidance for adding the card to a phone wallet (manual entry — there is no one-tap button). Off: the guidance is hidden. Verve cards never show it." },
      { key: "vault_enabled", label: "Pulse Vault", type: "boolean", fallback: true, destructive: true,
        effect: "Off: no new vaults. Existing vaults still mature and can still be withdrawn — never trap a customer's savings." },
      /*
       * Ships OFF, and unlike the switches above it has never been on. Three things must be
       * true before an operator opens it, and two of them fail in a way that looks like a
       * customer problem rather than a configuration problem:
       *
       *   1. SUREGIFTS_PUBLIC_KEY / SUREGIFTS_SECRET_KEY are set.
       *   2. Our egress IP is on the provider's allowed-IP list. A correct key pair still
       *      gets a 401 from an unlisted IP, so this failure is indistinguishable from bad
       *      credentials from the outside.
       *   3. The `voucher_orders` table exists — the boot migration is deliberately
       *      non-fatal, so a failed migration leaves the rest of the bank running and this
       *      product is the only thing that would break.
       *
       * Readiness reports all three under `suregifts`; check it there before flipping this.
       */
      { key: "vouchers_enabled", label: "PulseGifts gift cards", type: "boolean", fallback: false, destructive: true,
        effect: "OFF until the gift-card provider is live: keys set, our egress IP on their allowed-IP list, and the voucher table migrated — check Readiness first. Off: no new gift-card purchases are accepted, before any debit. Gift cards already bought stay visible and their codes stay revealable — never strand something a customer has paid for." },
    ],
  },
  {
    title: "Maintenance mode",
    blurb: "The blunt instrument. Shows every customer your message instead of the app.",
    tone: "danger",
    items: [
      { key: "maintenance_mode", label: "Maintenance mode", type: "boolean", fallback: false, destructive: true,
        effect: "On: customers see the message below instead of using PulsePay. This affects everyone at once." },
      { key: "maintenance_message", label: "Message shown to customers", type: "string",
        fallback: "PulsePay is under maintenance. Please check back soon.",
        effect: "Say what is happening and when you expect it back. This is the only thing they will see." },
    ],
  },
  {
    title: "Velocity limits",
    blurb: "Ceilings applied on top of a customer's KYC tier. The tighter of the two wins.",
    items: [
      { key: "max_single_transfer_ngn", label: "Max per transfer", type: "number", fallback: 500000, naira: true,
        effect: "A single transfer above this is refused." },
      { key: "max_daily_transfer_ngn", label: "Max transfers per day", type: "number", fallback: 1000000, naira: true,
        effect: "Rolling 24-hour total across all of a customer's transfers." },
      { key: "min_transfer_ngn", label: "Min per transfer", type: "number", fallback: 100, naira: true,
        effect: "Transfers below this are refused. Guards against fee-farming with dust amounts." },
      { key: "max_add_funds_daily_ngn", label: "Max funding per day", type: "number", fallback: 5000000, naira: true,
        effect: "Rolling 24-hour inbound funding ceiling per customer." },
    ],
  },
  {
    title: "Fees",
    blurb:
      "Every fee is OFF by default. Turning one on starts charging real customers on the next transaction — there is no preview.",
    items: [
      { key: "inbound_fee_enabled", label: "Charge a funding fee", type: "boolean", fallback: false,
        effect: "On: every deposit is charged, using the type and rate below." },
      { key: "inbound_fee_type", label: "Funding fee type", type: "string", fallback: "flat",
        effect: "Either 'flat' or 'percentage'. Anything else is rejected by the API." },
      { key: "inbound_flat_rate", label: "Funding flat fee", type: "number", fallback: 25, naira: true,
        effect: "Charged on every deposit when the funding fee type is 'flat'. Ignored when the type is 'percentage'." },
      { key: "inbound_percentage_rate", label: "Funding fee %", type: "number", fallback: 0.5,
        effect: "Used when the type is 'percentage'. 0.5 means half a percent, not fifty." },
      { key: "inbound_cap", label: "Funding fee cap", type: "number", fallback: 50, naira: true,
        effect: "Ceiling on the funding fee however large the deposit." },
      { key: "vas_convenience_fee_enabled", label: "Charge a utility convenience fee", type: "boolean", fallback: false,
        effect: "On: electricity and cable payments carry the flat fee below." },
      { key: "utility_convenience_fee", label: "Utility convenience fee", type: "number", fallback: 100, naira: true,
        effect: "Flat fee added to electricity and cable payments." },
      { key: "outbound_fee_flat_rate", label: "Transfer fee fallback", type: "number", fallback: 50, naira: true,
        effect: "Charged only when no pricing tier covers the amount. Do not set this to 0 — an empty tier table would then make every transfer free while we are still charged by the bank partner." },
      { key: "absorb_kyc_costs", label: "Absorb KYC lookup costs", type: "boolean", fallback: true,
        effect: "On (default): PulsePay pays for BVN/NIN lookups. Off: the customer is charged the fee below." },
      { key: "kyc_lookup_fee", label: "KYC lookup fee", type: "number", fallback: 50, naira: true,
        effect: "Only charged when 'Absorb KYC lookup costs' is off." },
    ],
  },
  {
    title: "Airtime & data margin",
    blurb:
      "Expressed as a discount off face value: the customer is debited (amount − margin) and the full face value is delivered. This is the instant checkout discount, not a wallet credit.",
    items: [
      { key: "airtime_commission_percent", label: "Airtime margin %", type: "number", fallback: 5,
        effect: "5 means a ₦1,000 top-up debits ₦950 and delivers ₦1,000. Clearing this field does NOT mean zero — the default is 5." },
      { key: "data_commission_percent", label: "Data margin %", type: "number", fallback: 0,
        effect: "0 means the customer pays face value. Per-plan flat discounts are set under Biller Pricing." },
    ],
  },
  {
    title: "Referrals",
    blurb: "Cash paid to both sides of a successful referral, and the budget that caps it.",
    items: [
      { key: "referral_enabled", label: "Referral programme", type: "boolean", fallback: true,
        effect: "Off: no new referrals are credited. Already-approved payouts are unaffected." },
      { key: "referral_cash_reward_ngn", label: "Reward per referral", type: "number", fallback: 500, naira: true,
        effect: "Paid to BOTH the referrer and the referee, so the real cost is twice this." },
      { key: "referral_cash_budget_cap_ngn", label: "Total budget", type: "number", fallback: 1000000, naira: true,
        effect: "The promotion stops paying once the running total reaches this." },
      { key: "referral_funding_threshold_ngn", label: "Referee must fund at least", type: "number", fallback: 1000, naira: true,
        effect: "Anti-abuse. Without a funding requirement a farm of unfunded accounts collects cash." },
      { key: "referral_auto_payout", label: "Pay out automatically", type: "boolean", fallback: false,
        effect: "Off (default): an operator approves each referral and no money moves unattended. On: paid the moment it is earned." },
    ],
  },
  {
    title: "Security & alerts",
    blurb: "Controls that affect who can act, and when you get told about a problem.",
    items: [
      { key: "admin_webauthn_required", label: "Require a passkey for admin sign-in", type: "boolean", fallback: false,
        effect: "On: every admin must use a registered passkey. Register yours FIRST — turning this on without one locks you out of this panel." },
      { key: "float_alert_threshold_usd", label: "USD wallet float alert", type: "number", fallback: 0,
        effect: "Off at 0 (recommended — customer USD is held on cards at the issuer, not in wallets). Set a positive USD amount only to watch a USD wallet float you actually keep; you're then alerted when it drops below it." },
    ],
  },
];

/** Every key this panel manages, in display order. Exported for the parity test. */
export const MANAGED_CONTROL_KEYS = CONTROL_GROUPS.flatMap((g) => g.items.map((i) => i.key));

interface ControlRow {
  key: string;
  value: unknown;
}

/** `bank_controls.value` is text; a stored boolean arrives as "true"/"false". */
function coerce(raw: unknown, type: ControlType, fallback: boolean | number | string) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (type === "boolean") return raw === true || raw === "true" || raw === 1 || raw === "1";
  if (type === "number") {
    const n = typeof raw === "number" ? raw : Number(String(raw).replace(/,/g, ""));
    return Number.isFinite(n) ? n : fallback;
  }
  return String(raw);
}

export default function KillSwitchPanel() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const { data: controls = [], isLoading } = useQuery<ControlRow[]>({
    queryKey: ["/api/admin/controls"],
  });

  /** Current server value per key, or undefined when the key has never been written. */
  const stored = useMemo(() => {
    const m = new Map<string, unknown>();
    for (const c of Array.isArray(controls) ? controls : []) m.set(c.key, c.value);
    return m;
  }, [controls]);

  const mutation = useMutation({
    mutationFn: ({ key, value }: { key: string; value: boolean | number | string }) =>
      apiRequest("PATCH", `/api/admin/controls/${key}`, { value }).then((r) => r.json()),
    onSuccess: (_d, vars) => {
      /*
       * Invalidate, not refetch: the customer-facing service flags are read through the same
       * controls on the server, and an operator who has just disabled a product must see the new
       * state reflected here rather than the value they were looking at when they clicked.
       */
      queryClient.invalidateQueries({ queryKey: ["/api/admin/controls"] });
      setDrafts((d) => {
        const next = { ...d };
        delete next[vars.key];
        return next;
      });
      toast({ title: "Saved", description: `${vars.key} is now ${String(vars.value)}.` });
    },
    onError: (e: any) =>
      toast({ title: "Not saved", description: toUserMessage(e), variant: "destructive" }),
  });

  if (isLoading) {
    return (
      <div className="space-y-3">
        {[1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-32 rounded-2xl" />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-5 max-w-3xl">
      <div className="flex gap-3 p-4 rounded-2xl bg-warning-surface border border-warning/30">
        <ShieldAlert className="w-5 h-5 text-warning shrink-0 mt-0.5" />
        <div className="text-sm text-muted-foreground leading-relaxed">
          <strong className="text-warning">These take effect immediately, for every customer.</strong>{" "}
          There is no staging step and no confirmation dialog — the switch <em>is</em> the action.
          Every change is written to the audit log against your account.
        </div>
      </div>

      {CONTROL_GROUPS.map((group) => (
        <div
          key={group.title}
          className={`rounded-2xl border bg-card p-5 space-y-4 ${
            group.tone === "danger" ? "border-destructive/30" : "border-border/60"
          }`}
          data-testid={`control-group-${group.title.replace(/\s+/g, "-").toLowerCase()}`}
        >
          <div>
            <h3 className="font-bold text-base flex items-center gap-2">
              {group.tone === "danger" && <Power className="w-4 h-4 text-destructive" />}
              {group.title}
            </h3>
            <p className="text-xs text-muted-foreground mt-1 leading-relaxed">{group.blurb}</p>
          </div>

          <div className="divide-y divide-border/50">
            {group.items.map((spec) => {
              const isSet = stored.has(spec.key);
              const current = coerce(stored.get(spec.key), spec.type, spec.fallback);
              const draft = drafts[spec.key];
              const dirty = draft !== undefined && draft !== String(current);
              const busy = mutation.isPending && mutation.variables?.key === spec.key;

              return (
                <div key={spec.key} className="py-3.5 first:pt-0 last:pb-0">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Label className="text-sm font-semibold">{spec.label}</Label>
                        <code className="text-micro text-muted-foreground">{spec.key}</code>
                        {!isSet && (
                          <span
                            className="text-micro px-1.5 py-0.5 rounded bg-muted text-muted-foreground"
                            title="Never explicitly set — showing the server default"
                          >
                            default
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                        {spec.effect}
                      </p>
                    </div>

                    {spec.type === "boolean" ? (
                      <div className="flex items-center gap-2 shrink-0 pt-0.5">
                        {busy && <Loader2 className="w-3.5 h-3.5 animate-spin text-muted-foreground" />}
                        <Switch
                          checked={current === true}
                          disabled={mutation.isPending}
                          onCheckedChange={(next) =>
                            mutation.mutate({ key: spec.key, value: next })
                          }
                          data-testid={`switch-${spec.key}`}
                        />
                      </div>
                    ) : null}
                  </div>

                  {spec.type !== "boolean" && (
                    <div className="flex items-center gap-2 mt-2.5">
                      {spec.naira && (
                        <span className="text-sm text-muted-foreground shrink-0">₦</span>
                      )}
                      <Input
                        value={draft ?? String(current)}
                        onChange={(e) =>
                          setDrafts((d) => ({ ...d, [spec.key]: e.target.value }))
                        }
                        inputMode={spec.type === "number" ? "decimal" : "text"}
                        className="h-9"
                        data-testid={`input-${spec.key}`}
                      />
                      <Button
                        size="sm"
                        className="h-9 shrink-0"
                        disabled={!dirty || mutation.isPending}
                        onClick={() => {
                          const raw = draft ?? String(current);
                          if (spec.type === "number") {
                            const n = Number(raw.replace(/,/g, ""));
                            /*
                             * Blocked here as well as on the server, so a typo becomes a message
                             * rather than a 400 the operator has to interpret. `parseFloat` would
                             * accept "50abc" as 50 — `Number` refuses it, which is what we want for
                             * a value that prices real transactions.
                             */
                            if (!Number.isFinite(n)) {
                              toast({
                                title: "Not a number",
                                description: `"${raw}" is not a valid value for ${spec.key}.`,
                                variant: "destructive",
                              });
                              return;
                            }
                            mutation.mutate({ key: spec.key, value: n });
                            return;
                          }
                          mutation.mutate({ key: spec.key, value: raw });
                        }}
                        data-testid={`save-${spec.key}`}
                      >
                        {busy ? <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> : null}
                        Save
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}

      <div className="flex gap-2.5 p-3.5 rounded-xl bg-muted/40 border border-border/50">
        <AlertTriangle className="w-4 h-4 text-muted-foreground shrink-0 mt-0.5" />
        <p className="text-xs text-muted-foreground leading-relaxed">
          A control marked <strong>default</strong> has never been written. It is showing the value
          the server actually uses, not a guess — saving it simply makes that value explicit.
        </p>
      </div>
    </div>
  );
}
