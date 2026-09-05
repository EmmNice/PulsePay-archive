/**
 * Per-biller utility convenience fees.
 *
 * ## Why this screen exists
 *
 * There used to be ONE flat fee, `utility_convenience_fee`, applied to electricity and cable
 * alike — `computeUtilityConvenienceFee()` took no arguments and both purchase routes called
 * it identically. So "₦200 on DSTV, ₦100 on Startimes, nothing on electricity" could not be
 * expressed at all.
 *
 * This edits `vas_convenience_fees`, which is per biller. One rule, deliberately:
 * **the fee is the value recorded for that exact biller, and an empty box means no fee.**
 * There is no flat fallback and no per-kind default, because a precedence ladder between two
 * settings is exactly how the previous pricing bug happened — an operator read two controls
 * as one and typed a fee into a discount table.
 *
 * ## Why the master switch is ALSO here
 *
 * It is still owned by Kill Switches — that tab is where you go to stop things during an
 * incident, and it must keep working. But it is mirrored here, operable, because the split cost
 * a real operator a real afternoon:
 *
 *   > "I have set the DStv fee and it's still not appearing."
 *
 * They had. ₦200 against DSTV, saved, correct. `vas_convenience_fee_enabled` was still false,
 * so `computeUtilityConvenienceFee` returned 0 and the checkout sheet said "Service fee: Free" —
 * which is indistinguishable, from the outside, from a fee that was never configured. Two
 * settings that must agree, on two different tabs, with only one of them where the work happens.
 *
 * A banner pointing at the other tab was the previous mitigation and it was not enough: it
 * still asks somebody to leave the screen they are working on, find a toggle in a list of
 * toggles, and come back. The switch is three lines of state. Putting it where the amounts are
 * turns "why is nothing charged?" into a question the screen answers before it is asked.
 */
import { memo, useCallback, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";

import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";

/** The control this panel owns. */
export const UTILITY_FEES_KEY = "vas_convenience_fees";
/**
 * The master switch. Owned by Kill Switches, mirrored here.
 *
 * Both panels PATCH the same control, so whichever one you use, the other reflects it on its
 * next read. There is no second source of truth — see the note at the top of this file for why
 * it is worth operating from two places.
 */
export const MASTER_SWITCH_KEY = "vas_convenience_fee_enabled";

const CABLE_BILLERS = ["DSTV", "GOTV", "Startimes"] as const;
const DISCOS = ["IKEJA", "EKO", "AEDC", "PHED", "KANO", "ENUGU", "IBEDC", "BEDC", "JOS", "KADUNA"] as const;

type FeeTable = Partial<Record<"cable" | "electricity", Record<string, number>>>;

interface ControlRow {
  key: string;
  value: string;
}

/**
 * One grid of biller fee inputs.
 *
 * Declared at MODULE level and memoised. A component declared inside a render body gets a new
 * identity every render, which React reads as a different element type — it remounts the whole
 * subtree and destroys the focused input on every keystroke. That is the exact bug that closed
 * the keyboard on this tab, and `admin-discount-inputs-keep-focus.test.ts` now forbids it
 * repo-wide.
 */
const FeeGrid = memo(function FeeGrid({
  kind,
  billers,
  valueFor,
  setValue,
  effectiveFor,
}: {
  kind: "cable" | "electricity";
  billers: readonly string[];
  valueFor: (kind: "cable" | "electricity", biller: string) => string;
  setValue: (kind: "cable" | "electricity", biller: string, value: string) => void;
  /** What checkout will actually add, master switch included. */
  effectiveFor: (kind: "cable" | "electricity", biller: string) => number;
}) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {billers.map((biller) => (
        <label key={biller} className="space-y-1">
          <span className="block text-micro font-semibold uppercase tracking-wide text-muted-foreground">
            {biller}
          </span>
          <div className="relative">
            <Input
              inputMode="decimal"
              placeholder="0"
              value={valueFor(kind, biller)}
              onChange={(e) => setValue(kind, biller, e.target.value)}
              className="pr-7"
              data-testid={`input-fee-${kind}-${biller}`}
            />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-caption text-muted-foreground">
              ₦
            </span>
          </div>
          {/*
            Shown only when the box and the checkout disagree — i.e. an amount is typed but the
            master switch is off. Printing "charging ₦200" under a box that says 200 would be
            noise; printing "charging ₦0" under one that says 200 is the whole answer.
          */}
          {(() => {
            const typed = valueFor(kind, biller).trim();
            if (typed === "") return null;
            const n = Number(typed);
            if (!Number.isFinite(n) || n <= 0) return null;
            const effective = effectiveFor(kind, biller);
            if (effective === n) return null;
            return (
              <span
                className="block text-micro font-medium text-amber-600 dark:text-amber-500"
                data-testid={`fee-suppressed-${kind}-${biller}`}
              >
                charging ₦{effective}
              </span>
            );
          })()}
        </label>
      ))}
    </div>
  );
});

export function UtilityFeeSettings() {
  const { toast } = useToast();
  const [draft, setDraft] = useState<Record<string, string> | null>(null);

  const controlsQ = useQuery<ControlRow[]>({ queryKey: ["/api/admin/controls"] });

  const controls = useMemo(() => controlsQ.data ?? [], [controlsQ.data]);
  const masterOn = useMemo(
    () => controls.find((c) => c.key === MASTER_SWITCH_KEY)?.value?.trim().toLowerCase() === "true",
    [controls],
  );

  /** The stored table, tolerating a malformed value as "nothing configured". */
  const stored = useMemo<FeeTable>(() => {
    const raw = controls.find((c) => c.key === UTILITY_FEES_KEY)?.value;
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }, [controls]);

  /*
   * Both callbacks are `useCallback`-wrapped so `FeeGrid`'s memo actually bites — a fresh
   * `onChange` identity each render would make its props compare unequal every time.
   */
  const valueFor = useCallback(
    (kind: "cable" | "electricity", biller: string): string => {
      const id = `${kind}.${biller}`;
      if (draft && id in draft) return draft[id];
      const value = stored[kind]?.[biller];
      return value === undefined ? "" : String(value);
    },
    [draft, stored],
  );

  const setValue = useCallback(
    (kind: "cable" | "electricity", biller: string, value: string) =>
      setDraft((prev) => ({ ...(prev ?? {}), [`${kind}.${biller}`]: value })),
    [],
  );

  const save = useMutation({
    mutationFn: async (table: FeeTable) => {
      const r = await apiRequest("PATCH", `/api/admin/controls/${UTILITY_FEES_KEY}`, {
        value: JSON.stringify(table),
      });
      return r.json();
    },
    onSuccess: () => {
      toast({
        title: "Fees saved",
        description: masterOn
          ? "Applied at checkout immediately."
          : "Saved — but the master switch is OFF, so nothing is being charged yet.",
      });
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/controls"] });
      setDraft(null);
    },
    onError: (e) =>
      toast({
        title: "Could not save fees",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      }),
  });

  const submit = () => {
    /*
     * Rebuilt from what is on screen, so clearing a box REMOVES the fee rather than leaving
     * the previous value behind. An empty box means "no fee", and that has to be expressible
     * — otherwise a fee can be added but never taken away.
     */
    const next: FeeTable = {};
    const add = (kind: "cable" | "electricity", billers: readonly string[]) => {
      const table: Record<string, number> = {};
      for (const biller of billers) {
        const raw = valueFor(kind, biller).trim();
        if (raw === "") continue;
        const n = Number(raw);
        // Zero is KEPT: "explicitly free" is a legitimate thing to record, and it is
        // different from "not configured".
        if (Number.isFinite(n) && n >= 0) table[biller] = n;
      }
      if (Object.keys(table).length > 0) next[kind] = table;
    };
    add("cable", CABLE_BILLERS);
    add("electricity", DISCOS);
    save.mutate(next);
  };

  /**
   * Flip the master switch from this panel.
   *
   * Separate mutation from `save` deliberately: turning charging on is not the same action as
   * editing an amount, and bundling them would mean a operator who only wanted to correct a
   * typo could not do so without also deciding whether to start charging.
   */
  const toggleMaster = useMutation({
    mutationFn: async (next: boolean) => {
      const r = await apiRequest("PATCH", `/api/admin/controls/${MASTER_SWITCH_KEY}`, {
        value: String(next),
      });
      return r.json();
    },
    onSuccess: (_data, next) => {
      toast({
        title: next ? "Convenience fees are now live" : "Convenience fees switched off",
        description: next
          ? "Every amount set below is now added at checkout."
          : "Nothing is being charged. The amounts below are kept.",
      });
      void queryClient.invalidateQueries({ queryKey: ["/api/admin/controls"] });
    },
    onError: (e) =>
      toast({
        title: "Could not change the switch",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      }),
  });

  const dirty = draft !== null && Object.keys(draft).length > 0;

  /**
   * What a customer is actually charged for this biller, right now.
   *
   * Deliberately mirrors `computeUtilityConvenienceFee`: the master switch forces zero
   * regardless of what is stored. This is the number the operator came to the screen to find
   * out, and computing it here rather than describing it in prose is what makes "I set it and
   * it's not appearing" answerable at a glance.
   */
  const effectiveFor = useCallback(
    (kind: "cable" | "electricity", biller: string): number => {
      if (!masterOn) return 0;
      const raw = valueFor(kind, biller).trim();
      if (raw === "") return 0;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    },
    [masterOn, valueFor],
  );

  /** Billers that have an amount recorded but are charging nothing because the switch is off. */
  const suppressed = useMemo(() => {
    if (masterOn) return [];
    const out: string[] = [];
    for (const [kind, billers] of [
      ["cable", CABLE_BILLERS],
      ["electricity", DISCOS],
    ] as const) {
      for (const biller of billers) {
        const raw = valueFor(kind, biller).trim();
        if (raw !== "" && Number(raw) > 0) out.push(biller);
      }
    }
    return out;
  }, [masterOn, valueFor]);

  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-bold text-foreground">Utility fees — per biller</h2>
        <Button
          size="sm"
          onClick={submit}
          disabled={!dirty || save.isPending}
          variant={dirty ? "default" : "outline"}
          data-testid="button-save-utility-fees"
        >
          {save.isPending ? "Saving…" : "Save fees"}
        </Button>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        A <span className="font-medium text-foreground">convenience fee ADDED</span> to the bill, not
        a discount. ₦2,150 of DSTV with a ₦200 fee debits the customer{" "}
        <span className="font-medium text-foreground">₦2,350</span>. Leave a field empty for no fee —
        that is how electricity carries none.
      </p>

      {/*
        The master switch lives elsewhere, so say so rather than letting somebody fill this in
        and wonder why nothing is charged. A fee editor that silently does nothing is the same
        trap as the discount boxes that were removed from this tab.
      */}
      {/*
        The switch, not a signpost to it.
        See the note at the top of this file: pointing at another tab is what produced "I have
        set the DStv fee and it's still not appearing."
      */}
      <div
        className={`mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 ${
          masterOn ? "border-border bg-muted/30" : "border-amber-500/40 bg-amber-500/10"
        }`}
        data-testid={masterOn ? "utility-fee-master-on" : "utility-fee-master-off"}
      >
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            {masterOn ? "Convenience fees are live" : "Nothing is being charged yet"}
          </p>
          <p className="text-caption text-muted-foreground">
            {masterOn ? (
              <>
                Every amount below is added at checkout. Also on the{" "}
                <span className="font-medium text-foreground">Kill Switches</span> tab as{" "}
                <span className="font-medium text-foreground">Charge a utility convenience fee</span>.
              </>
            ) : suppressed.length > 0 ? (
              <>
                {/*
                  Naming the billers is the point. "A switch is off somewhere" is a puzzle;
                  "DSTV is set to ₦200 and charging ₦0" is a fact an operator can act on.
                */}
                <span className="font-medium text-foreground">
                  {suppressed.join(", ")}
                </span>{" "}
                {suppressed.length === 1 ? "has an amount" : "have amounts"} set below, but{" "}
                {suppressed.length === 1 ? "it is" : "they are"} charging{" "}
                <span className="font-medium text-foreground">₦0</span> until this is switched on.
              </>
            ) : (
              <>Set the amounts below, then switch this on.</>
            )}
          </p>
        </div>
        <Button
          size="sm"
          variant={masterOn ? "outline" : "default"}
          onClick={() => toggleMaster.mutate(!masterOn)}
          disabled={toggleMaster.isPending}
          data-testid="button-toggle-utility-fee-master"
        >
          {toggleMaster.isPending
            ? "Saving…"
            : masterOn
              ? "Switch off"
              : "Switch on"}
        </Button>
      </div>

      {controlsQ.isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : controlsQ.isError ? (
        <p className="text-sm text-destructive">Could not load fee settings.</p>
      ) : (
        <Card className="space-y-6 p-card">
          <section>
            <h3 className="mb-2 text-body-strong text-foreground">Cable TV — flat naira per biller</h3>
            <FeeGrid
              kind="cable"
              billers={CABLE_BILLERS}
              valueFor={valueFor}
              setValue={setValue}
              effectiveFor={effectiveFor}
            />
          </section>

          <section>
            <h3 className="mb-2 text-body-strong text-foreground">Electricity — flat naira per disco</h3>
            <p className="mb-2 text-caption text-muted-foreground">
              Leave every box empty to charge nothing on electricity.
            </p>
            <FeeGrid
              kind="electricity"
              billers={DISCOS}
              valueFor={valueFor}
              setValue={setValue}
              effectiveFor={effectiveFor}
            />
          </section>
        </Card>
      )}
    </div>
  );
}
