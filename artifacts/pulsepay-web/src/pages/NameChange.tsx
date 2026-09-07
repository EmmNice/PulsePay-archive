/**
 * Correcting the name or date of birth on the account.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this is its own page
 *
 * The form used to sit two thirds of the way down Personal details, under the identity rows, behind a
 * heading — "Something wrong here?" — that only makes sense once you have already scrolled past the
 * thing that is wrong. Personal details is a page customers open to check their own phone number, so a
 * request that a person reviews over three days was parked behind one nobody scrolls.
 *
 * It is now a Services entry, alongside the other things a customer ASKS PulsePay to do and then waits
 * for an answer on: a limit upgrade, a broadband subscription, a support case. A correction to the
 * name on a bank account is exactly that shape — a request with a review and an outcome, not a setting
 * you toggle.
 *
 * Personal details still SHOWS the name and now carries a row pointing here, which it has to: somebody
 * who opens that page BECAUSE their name is wrong is looking at the wrong name right now, and a page
 * that displays the problem while offering no way to report it would be worse than the buried card was.
 *
 * ## Parity with mobile
 *
 * `app/name-change.tsx` in the mobile app is the same screen with the same two sections in the same
 * order, and the logic under both is the parity-pinned pair in `features/profile/changeRequestLogic.ts`
 * / `lib/changeRequestLogic.ts`. Keeping the two apps structurally the same is what makes those parity
 * tests mean anything.
 */

import { useState } from "react";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import { Pencil, X } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toUserMessage } from "@/lib/errors";
import { ChangeRequestCard } from "@/features/profile/ChangeRequestCard";

export default function NameChange() {
  const { user } = useAuth();
  const { toast } = useToast();
  const allowNameEdit = !!(user as any)?.allowNameEdit;

  const [showNameEdit, setShowNameEdit] = useState(false);
  const [editFirstName, setEditFirstName] = useState(user?.firstName || "");
  const [editMiddleName, setEditMiddleName] = useState((user as any)?.middleName || "");
  const [editLastName, setEditLastName] = useState((user as any)?.lastName || "");

  const updateMutation = useMutation({
    mutationFn: async (data: { firstName: string; middleName: string; lastName: string }) => {
      const res = await apiRequest("PATCH", "/api/auth/profile", data);
      if (!res.ok) { const e = await res.json(); throw new Error(e.message); }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      setShowNameEdit(false);
      toast({ title: "Name updated", description: "Your name has been saved." });
    },
    onError: (e: any) => toast({ title: "Error", description: toUserMessage(e, "generic"), variant: "destructive" }),
  });

  return (
    <Layout title="Name and date of birth">
      <div className="px-4 pb-8 max-w-lg mx-auto">
        {/*
          Said once, at the top. On Personal details this context came from the surrounding identity
          rows; on a page of its own it has to be stated, or the customer meets a form with no idea
          that a person reads it or how long that takes.
        */}
        <p className="text-sm text-muted-foreground mb-4">
          Your name and date of birth are on your bank account, so a person checks every change.
          Nothing changes until it is approved.
        </p>

        {/*
          The normal path. `allowNameEdit` below is the support exception rather than the only door —
          see features/profile/changeRequestLogic.ts for why that order was backwards.
        */}
        <ChangeRequestCard
          current={{
            firstName: user?.firstName ?? null,
            middleName: (user as any)?.middleName ?? null,
            lastName: user?.lastName ?? null,
            dateOfBirth: (user as any)?.dateOfBirth ?? null,
          }}
          /* The default for the consent — the address the bank will use to confirm the request. */
          accountEmail={user?.email ?? null}
          /*
           * The pending-name columns, passed in rather than re-queried: this page already holds the
           * auth user, and a second source for "what is this customer's name" is how the header and
           * the card end up disagreeing.
           */
          scheduledNameSource={user as any}
        />

        {/* Name edit — the one-time unlock an admin can still grant directly. */}
        {allowNameEdit && (
          <div className="rounded-2xl border border-primary/30 bg-primary/5 dark:bg-primary/10 overflow-hidden mb-4">
            <button className="w-full flex items-center justify-between px-5 py-4"
              onClick={() => { setShowNameEdit(v => !v); if (!showNameEdit) { setEditFirstName(user?.firstName || ""); setEditMiddleName((user as any)?.middleName || ""); setEditLastName((user as any)?.lastName || ""); } }}>
              <div className="flex items-center gap-3">
                {showNameEdit ? <X className="w-4 h-4 text-primary" /> : <Pencil className="w-4 h-4 text-primary" />}
                <div>
                  <p className="font-semibold text-sm text-primary">Update Your Name</p>
                  <p className="text-xs text-muted-foreground">One-time edit granted by support</p>
                </div>
              </div>
            </button>
            {showNameEdit && (
              <div className="px-5 pb-5 space-y-3 border-t border-primary/20">
                <div className="space-y-1 pt-3"><Label className="text-xs">First Name</Label>
                  <Input value={editFirstName} onChange={e => setEditFirstName(e.target.value)} placeholder="First name" className="rounded-xl h-10 text-sm" /></div>
                <div className="space-y-1"><Label className="text-xs">Middle Name</Label>
                  <Input value={editMiddleName} onChange={e => setEditMiddleName(e.target.value)} placeholder="Middle name (optional)" className="rounded-xl h-10 text-sm" /></div>
                <div className="space-y-1"><Label className="text-xs">Last Name</Label>
                  <Input value={editLastName} onChange={e => setEditLastName(e.target.value)} placeholder="Last name" className="rounded-xl h-10 text-sm" /></div>
                <button className="w-full h-12 rounded-xl bg-primary-fill text-primary-foreground text-sm font-bold hover:opacity-90 active:scale-[0.98] transition-all disabled:opacity-50"
                  disabled={updateMutation.isPending || !editFirstName.trim()}
                  onClick={() => updateMutation.mutate({ firstName: editFirstName.trim(), middleName: editMiddleName.trim(), lastName: editLastName.trim() })}>
                  {updateMutation.isPending ? "Saving..." : "Save Name"}
                </button>
                <p className="text-caption text-muted-foreground text-center">Permission auto-expires after saving.</p>
              </div>
            )}
          </div>
        )}
      </div>
    </Layout>
  );
}
