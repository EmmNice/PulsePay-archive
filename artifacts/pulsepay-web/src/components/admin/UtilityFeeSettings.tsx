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
 * ## Why it lives here rather than on Kill Switches
 *
 * Kill Switches holds scalar toggles and single numbers. This is a table keyed by biller, and
 * it belongs beside the other per-biller pricing. The master on/off switch stays on Kill
 * Switches, and this panel states plainly when it is off — a fee editor that silently changes
 * nothing because a switch elsewhere is off is the same class of trap as the discount boxes
 * that were removed from this tab.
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
/** The master switch, which lives on the Kill Switches tab. */
const MASTER_SWITCH_KEY = "vas_convenience_fee_enabled";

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
}: {
  kind: "cable" | "electricity";
  billers: readonly string[];
  valueFor: (kind: "cable" | "electricity", biller: string) => string;
  setValue: (kind: "cable" | "electricity", biller: string, value: string) => void;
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

  const dirty = draft !== null && Object.keys(draft).length > 0;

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
      {!masterOn && (
        <div
          className="mb-4 rounded-md border border-border bg-muted/40 p-3"
          data-testid="utility-fee-master-off"
        >
          <p className="text-sm text-muted-foreground">
            <span className="font-medium text-foreground">Nothing is being charged yet.</span> These
            fees only apply once{" "}
            <span className="font-medium text-foreground">Charge a utility convenience fee</span> is
            switched on, on the <span className="font-medium text-foreground">Kill Switches</span>{" "}
            tab. You can set the amounts here first.
          </p>
        </div>
      )}

      {controlsQ.isLoading ? (
        <Skeleton className="h-40 w-full" />
      ) : controlsQ.isError ? (
        <p className="text-sm text-destructive">Could not load fee settings.</p>
      ) : (
        <Card className="space-y-6 p-card">
          <section>
            <h3 className="mb-2 text-body-strong text-foreground">Cable TV — flat naira per biller</h3>
            <FeeGrid kind="cable" billers={CABLE_BILLERS} valueFor={valueFor} setValue={setValue} />
          </section>

          <section>
            <h3 className="mb-2 text-body-strong text-foreground">Electricity — flat naira per disco</h3>
            <p className="mb-2 text-caption text-muted-foreground">
              Leave every box empty to charge nothing on electricity.
            </p>
            <FeeGrid kind="electricity" billers={DISCOS} valueFor={valueFor} setValue={setValue} />
          </section>
        </Card>
      )}
    </div>
  );
}
