import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, ApiError, API_BASE, newIdempotencyKey } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { UnifiedReceipt, type UnifiedReceiptProps } from "@/components/UnifiedReceipt";
import { useLocation } from "wouter";
import {
  ArrowRight,
  Loader2,
  CheckCircle2,
  Users,
  Building2,
  X,
  ChevronDown,
  ChevronUp,
  Search,
  ArrowLeftRight,
  AlertCircle,
  RotateCcw,
} from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useWallet } from "@/hooks/use-wallet";
import { PinSetupModal } from "@/components/PinSetupModal";
import { PinVerifyModal } from "@/components/PinVerifyModal";
import { toUserMessage } from "@/lib/errors";
import { BankLogo } from "@/components/brand/BankLogo";

interface Bank { name: string; code: string; }
interface Beneficiary {
  recipientAccountNumber: string;
  recipientAccountName: string;
  recipientBankCode: string;
  recipientBankName: string;
  transferType?: string;
  useCount?: number;
  createdAt: string;
}

const AVATAR_COLORS = [
  { bg: "#DBEAFE", text: "#1D4ED8" }, { bg: "#D1FAE5", text: "#065F46" },
  { bg: "#FEF3C7", text: "#92400E" }, { bg: "#EDE9FE", text: "#5B21B6" },
  { bg: "#FCE7F3", text: "#9D174D" }, { bg: "#DCFCE7", text: "#166534" },
  { bg: "#FEE2E2", text: "#991B1B" }, { bg: "#E0E7FF", text: "#3730A3" },
];
function getAvatarColor(name: string) {
  return AVATAR_COLORS[(name.charCodeAt(0) || 0) % AVATAR_COLORS.length];
}

interface ResolvedUser {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  accountName: string;
  accountNumber: string;
  bankName: string;
}

type TransferStep = "type" | "recipient" | "amount" | "review" | "pin" | "processing" | "result";

export default function Transfer() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const { user } = useAuth();
  const { data: wallet } = useWallet();

  // Step state
  const [step, setStep] = useState<TransferStep>("type");
  const [transferType, setTransferType] = useState<"internal" | "external">("internal");

  // Duplicate modal
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  // PIN / security state
  const [showPinSetup, setShowPinSetup] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);

  // Fee preview
  const [feePreview, setFeePreview] = useState<{ fee: number; feeType: string; tierLabel: string; tokensRemaining: number } | null>(null);

  // Internal transfer state
  const [internalAccountNumber, setInternalAccountNumber] = useState("");
  const [resolvedUser, setResolvedUser] = useState<ResolvedUser | null>(null);
  const [internalAmount, setInternalAmount] = useState("");
  const [internalNote, setInternalNote] = useState("");

  // External transfer state
  const [selectedBank, setSelectedBank] = useState("");
  const [selectedBankName, setSelectedBankName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [verifiedAccount, setVerifiedAccount] = useState<{ accountName: string } | null>(null);
  const [externalAmount, setExternalAmount] = useState("");
  const [narration, setNarration] = useState("");
  const [bankSearch, setBankSearch] = useState("");
  const [showBankDropdown, setShowBankDropdown] = useState(false);

  // Beneficiaries state
  const [showAllBeneficiaries, setShowAllBeneficiaries] = useState(false);
  const [beneficiarySearch, setBeneficiarySearch] = useState("");
  const [showAccountSuggestions, setShowAccountSuggestions] = useState(false);

  // Result state
  const [receiptData, setReceiptData] = useState<UnifiedReceiptProps | null>(null);

  // Balance
  const balance = parseFloat(wallet?.balance ?? "0");

  // Lookup PulsePay user by account number
  const lookupMutation = useMutation({
    mutationFn: async (acctNum: string) => {
      const res = await fetch(`${API_BASE}/api/users/by-account?accountNumber=${encodeURIComponent(acctNum)}`, { credentials: "include" });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || "User not found");
      }
      return res.json() as Promise<ResolvedUser>;
    },
    onSuccess: (data) => {
      setResolvedUser(data);
    },
    onError: (e: Error) => {
      setResolvedUser(null);
      toast({ title: "Account not found", description: toUserMessage(e, "transfer"), variant: "destructive" });
    },
  });

  /*
   * The internal resolver's own guard. Same reasoning as the external one: the debounce
   * below reduces overlap, and this makes a late reply harmless rather than merely
   * unlikely.
   */

  // Fetch fee preview whenever the external amount changes
  useEffect(() => {
    const amt = parseFloat(externalAmount);
    if (!amt || amt <= 0) { setFeePreview(null); return; }
    const controller = new AbortController();
    fetch(`${API_BASE}/api/pricing/fee-preview?amount=${amt}`, { credentials: "include", signal: controller.signal })
      .then(r => r.json())
      .then(d => setFeePreview(d))
      .catch(() => {});
    return () => controller.abort();
  }, [externalAmount]);

  /**
   * Resolve a PulsePay account number to its owner — debounced, and cancelled.
   *
   * This fired IMMEDIATELY on reaching ten digits, with no debounce and no cancellation,
   * unlike the external-bank resolver 200 lines below and unlike both mobile equivalents.
   * Every paste, and every backspace-and-retype of the tenth digit, sent an uncancelled
   * request.
   *
   * The 500 ms quiet period matches the external path, and matters for the same reason:
   * correcting the last digit of an account number is normal, and each attempt costs a
   * rate-limited lookup.
   *
   * `cancelled` is the important half. The debounce prevents most overlap but not all —
   * type ten digits, wait, then correct one, and the first request can still be in flight
   * when the second starts. Nothing sequenced the responses, so on a slow connection a
   * LATE-ARRIVING STALE RESPONSE could overwrite a newer one and show the customer the
   * wrong beneficiary name for the number now in the field. That is a correctness bug that
   * only appears on 3G, i.e. exactly the target device. The fee-preview effect directly
   * above already used an AbortController for this; the resolver did not.
   */
  useEffect(() => {
    if (internalAccountNumber.length !== 10) {
      setResolvedUser(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      lookupMutation.mutate(internalAccountNumber, {
        // Only apply a result that still corresponds to what is in the field.
        onSuccess: (data) => { if (!cancelled) setResolvedUser(data); },
        onError: () => { if (!cancelled) setResolvedUser(null); },
      });
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [internalAccountNumber]);

  const { data: banks = [], isLoading: banksLoading, isError: banksError, refetch: refetchBanks } = useQuery<Bank[]>({
    queryKey: ["/api/transfers/banks"],
  });

  const { data: beneficiaries = [] } = useQuery<Beneficiary[]>({
    queryKey: ["/api/transfers/beneficiaries"],
  });

  /*
   * ── Derived lists, computed once per change instead of once per render ──────────
   *
   * This screen holds 27 pieces of state and had no memoisation at all, so every
   * keystroke anywhere — the amount field, the narration, the PIN — re-derived every
   * list below from scratch. These are not speculative caches; each one removes work
   * that was genuinely being repeated.
   */

  /**
   * The bank list, filtered by the search box.
   *
   * This was computed TWICE per render from identical expressions: once to build the
   * dropdown, and again immediately afterwards purely to ask whether it was empty
   * (`banks.filter(...).length === 0`). So the whole list was walked a second time to
   * answer a question the first walk already knew the answer to.
   *
   * The Nigerian bank list from 9PSB is several hundred institutions including
   * microfinance banks, and the old predicate called `bankSearch.toLowerCase()` inside
   * the loop — once per bank, per pass, for a value that cannot change during it. The
   * needle is lowercased once here instead.
   */
  const filteredBanks = useMemo(() => {
    const needle = bankSearch.trim().toLowerCase();
    if (!needle) return banks;
    return banks.filter((b) => b.name.toLowerCase().includes(needle));
  }, [banks, bankSearch]);

  /**
   * Saved recipients split by route.
   *
   * `beneficiaries.filter(b => b.transferType !== "internal")` appeared four separate
   * times in the render tree and in two event handlers. Splitting once means the list is
   * walked once per data change rather than four times per render — and, more usefully,
   * there is now one definition of "external recipient" rather than four copies of the
   * predicate that could drift apart.
   */
  const internalBeneficiaries = useMemo(
    () => beneficiaries.filter((b) => b.transferType === "internal"),
    [beneficiaries],
  );
  const externalBeneficiaries = useMemo(
    () => beneficiaries.filter((b) => b.transferType !== "internal"),
    [beneficiaries],
  );

  /**
   * External recipients whose account number starts with what has been typed.
   *
   * Computed twice from the same expression — once inside the `onFocus` handler to decide
   * whether to show the dropdown, and again in the render body to populate it. Both now
   * read this.
   *
   * Gated on three digits, matching the previous behaviour: a one- or two-digit prefix
   * matches almost every saved recipient, so the suggestion list is noise until then.
   */
  const accountNumberMatches = useMemo(() => {
    if (accountNumber.length < 3) return [];
    return externalBeneficiaries.filter((b) =>
      b.recipientAccountNumber.startsWith(accountNumber),
    );
  }, [externalBeneficiaries, accountNumber]);

  // Quick-select a saved beneficiary
  const selectBeneficiary = (b: Beneficiary) => {
    setSelectedBank(b.recipientBankCode);
    setSelectedBankName(b.recipientBankName);
    setAccountNumber(b.recipientAccountNumber);
    setVerifiedAccount({ accountName: b.recipientAccountName });
    setShowAllBeneficiaries(false);
    setBeneficiarySearch("");
  };

  const selectInternalBeneficiary = (b: Beneficiary) => {
    setInternalAccountNumber(b.recipientAccountNumber);
  };

  /*
   * There is deliberately no separate `verifyMutation` here any more.
   *
   * A dead `POST /api/transfers/verify-account` mutation used to sit alongside
   * the resolver below: nothing ever called it, but its `isPending` was still
   * read for the input spinner, which made it look as though this screen had two
   * name-enquiry paths. /resolve-account is the only one — it checks PulsePay's
   * own accounts first and falls through to the provider's name enquiry.
   */

  /**
   * Resolve the account as soon as there are 10 digits.
   *
   * Previously nothing happened until the customer had also opened a list of every
   * Nigerian bank and picked one — even when sending to another PulsePay account,
   * where we already know the bank. /resolve-account checks PulsePay's own
   * accounts first and fills in both the bank and the name with no provider call.
   *
   * For accounts at other banks the bank still has to be chosen: 9PSB's name
   * enquiry requires the bank code, and there is no operation that maps an account
   * number to its institution. The endpoint returns needsBank so this screen can
   * say what it still needs, without commenting on what the account is not.
   */
  const [resolveNotice, setResolveNotice] = useState<string | null>(null);
  /**
   * Why the last lookup failed, kept inline rather than only in a toast.
   *
   * A toast is gone in four seconds and takes the explanation with it. The
   * customer is then looking at a filled-in form with no account name, no reason
   * and no Continue button — indistinguishable from a broken screen. This keeps
   * the reason next to the field and offers the retry explicitly.
   */
  const [resolveError, setResolveError] = useState<string | null>(null);
  /**
   * The `(accountNumber|bankCode)` pair the in-flight resolve was issued for.
   *
   * A ref, not state, because changing it must not re-render — it exists purely so the
   * response handler can ask "is this still the answer to the question on screen?" and
   * discard a late reply for a pair the customer has moved away from.
   */
  const resolveRequestToken = useRef<string>("");
  /**
   * The sentence shown on the PulsePay step after a lookup moved the customer there.
   *
   * Kept separate from `resolveNotice` on purpose. `resolveNotice` belongs to the
   * bank-transfer field and is rewritten by the resolver every time the number or
   * the bank changes; the switch happened once and the explanation has to outlive
   * that churn, or the PulsePay step ends up showing "Select the recipient's bank"
   * — a prompt for a screen the customer is no longer on.
   */
  const [internalSwitchNotice, setInternalSwitchNotice] = useState<string | null>(null);

  const resolveMutation = useMutation({
    mutationFn: async (payload: { accountNumber: string; bankCode?: string }) => {
      const res = await apiRequest("POST", "/api/transfers/resolve-account", payload);
      /*
       * The token this request was issued under, carried through with the response so the
       * handler can tell whether it is still the answer to the question on screen. See the
       * note on `resolveRequestToken` in the debounce effect.
       */
      return { ...(await res.json()), __token: `${payload.accountNumber}|${payload.bankCode ?? ""}` };
    },
    onSuccess: (data: any) => {
      // A response for a (number, bank) pair the customer has since moved away from.
      // Applying it would show the wrong beneficiary name for what is now in the field.
      if (data?.__token && data.__token !== resolveRequestToken.current) return;
      if (data?.resolved && data.isInternal) {
        /*
         * This account belongs to another PulsePay customer. Switch the whole
         * flow to the PulsePay transfer path rather than staying on "Bank
         * Transfer" with a `bankCode: "pulsepay"` placeholder.
         *
         * The placeholder used to be submitted straight to
         * POST /api/transfers/external, which sends money out through 9PSB —
         * the fee, the routing and the receipt were all wrong for what is
         * actually an instant, free, internal movement. The backend now
         * refuses that request outright (ACCOUNT_IS_INTERNAL), but the correct
         * behaviour is to never construct it in the first place: resolving to a
         * PulsePay account IS the signal to route through
         * POST /api/transfers/internal, which resolves the recipient from our
         * own database rather than from anything the client asserts.
         */
        setTransferType("internal");
        setResolvedUser({
          userId: data.userId,
          firstName: null,
          lastName: null,
          accountName: data.accountName,
          accountNumber: data.accountNumber,
          bankName: "PulsePay",
        });
        setInternalAccountNumber(data.accountNumber);
        // Clear external-only state so a later switch back to "Bank Transfer"
        // does not carry over a stale bank/account pairing from this lookup —
        // including the number itself, which would otherwise resolve again and
        // bounce the customer straight back out of the flow they just chose.
        setSelectedBank("");
        setSelectedBankName("");
        setAccountNumber("");
        setVerifiedAccount(null);
        setResolveError(null);
        setResolveNotice(null);
        /*
         * Phrased as an offer, not a verdict.
         *
         * The customer chose "Bank Transfer" and typed a number that turns out to
         * be one of ours. That is good news — it costs them nothing and arrives
         * at once — so it is said that way. The previous wording described the
         * account rather than the benefit.
         */
        setInternalSwitchNotice(
          data.isSelf
            ? "This is your own account."
            : "This is a PulsePay account — send instantly and free instead?",
        );
        return;
      }
      if (data?.resolved) {
        /*
         * `resolved` alone is not enough to show a confirmed account.
         *
         * The reported bug: the provider answered `resolved: true` with an empty
         * `accountName`, and this set `verifiedAccount` to `{ accountName: "" }`.
         * That object is truthy, so the field drew its green tick, the status line
         * below it rendered a tick followed by nothing at all, and Continue
         * appeared — for an account whose holder was never identified. The name is
         * the entire point of the enquiry, so a blank one is a failed enquiry and
         * is routed to the error banner, which at least offers a retry.
         */
        const name = String(data.accountName ?? "").trim();
        if (!name) {
          setVerifiedAccount(null);
          setResolveNotice(null);
          setResolveError(
            "We couldn't confirm this account name. Check the number and the bank, then try again.",
          );
          return;
        }
        setVerifiedAccount({ accountName: name });
        if (data.bankName) setSelectedBankName(data.bankName);
        setResolveNotice(null);
        setResolveError(null);
        return;
      }
      setVerifiedAccount(null);
      setResolveError(null);
      /*
       * The neutral case: a 10-digit number with no bank chosen yet.
       *
       * The server's own `message` for this opens with "This isn't a PulsePay
       * account", which is noise on a screen the customer reached by choosing
       * Bank Transfer — they know. Worse, it reads as a rejection of the number
       * they just typed, which is what was reported. So this flow supplies its
       * own copy, which says only what is still needed. The server message is
       * still used for anything else it might report.
       */
      setResolveNotice(
        data?.needsBank
          ? "Select the recipient's bank and we'll confirm the account name."
          : (data?.message ?? null),
      );
    },
    onError: (e: Error) => {
      setVerifiedAccount(null);
      setResolveNotice(null);
      setResolveError(toUserMessage(e, "transfer"));
    },
  });

  /**
   * Fire the name enquiry off the customer's typing, with no button to press.
   *
   * Two rules make this safe to run automatically:
   *
   *   - Nothing is sent under 10 digits. A partial number cannot resolve, and
   *     asking is a billable provider call and a hit against
   *     `accountLookupLimiter`.
   *   - 500ms of quiet first. Correcting the last digit of an account number is
   *     normal, and without the delay each correction is another request; the
   *     endpoint is rate-limited, so spamming it means the request that matters
   *     is the one that gets refused.
   *
   * Re-runs when EITHER the number or the bank changes, because the name depends
   * on the pair — picking a different bank for the same number is a different
   * account, and must not keep showing the previous name.
   */
  useEffect(() => {
    if (accountNumber.length !== 10) {
      setVerifiedAccount(null);
      setResolveNotice(null);
      setResolveError(null);
      return;
    }
    /*
     * The request token is what makes a late response harmless.
     *
     * The debounce stops most overlap; it cannot stop all of it. Type ten digits, wait for
     * the request to go out, then change the bank — and the first response is still in
     * flight when the second request starts. Nothing ordered the two, so a late STALE
     * response could overwrite a newer one and display the wrong account holder's name for
     * the (number, bank) pair now on screen. On a 3G connection, where a resolve can take
     * longer than the debounce, that is not a rare race — and showing the wrong beneficiary
     * name is the single thing this lookup exists to prevent.
     *
     * A token rather than an AbortController because the handler this feeds does real work
     * (it can switch the whole flow to the internal-transfer path), so the check belongs
     * where the result is APPLIED, not where the request is made. The mutation's own
     * `onSuccess`/`onError` compare against this ref and return early when it has moved on.
     */
    const token = `${accountNumber}|${selectedBank}`;
    const t = setTimeout(() => {
      resolveRequestToken.current = token;
      resolveMutation.mutate({ accountNumber, ...(selectedBank ? { bankCode: selectedBank } : {}) });
    }, 500);
    return () => clearTimeout(t);
  }, [accountNumber, selectedBank]);

  /** Re-run the lookup the customer just watched fail, without retyping anything. */
  const retryResolve = () => {
    if (accountNumber.length !== 10) return;
    setResolveError(null);
    // Must claim the token too, or the retry's own response would be discarded as stale.
    resolveRequestToken.current = `${accountNumber}|${selectedBank}`;
    resolveMutation.mutate({ accountNumber, ...(selectedBank ? { bankCode: selectedBank } : {}) });
  };

  /**
   * Whether money-out is currently paused for this customer, and why.
   *
   * Read from the user record rather than discovered by being refused. Two independent
   * states can cause it — the PIN restriction and the credential-change cool-off — and
   * the PIN one is reported first because it is the stricter of the two.
   */
  const moneyOutBlock = (() => {
    const restrictedUntil = (user as any)?.transfersRestrictedUntil as string | null | undefined;
    if (restrictedUntil && new Date(restrictedUntil).getTime() > Date.now()) {
      const hours = Math.max(1, Math.ceil((new Date(restrictedUntil).getTime() - Date.now()) / 3_600_000));
      return {
        title: "Money out is paused",
        message:
          `After several incorrect PIN attempts, outgoing payments are paused for about ${hours} more ` +
          `hour${hours === 1 ? "" : "s"}. You can still receive money and view your history.`,
      };
    }
    const hold = (user as any)?.transferHold as { message?: string } | null | undefined;
    if (hold?.message) {
      return { title: "Transfers paused", message: hold.message };
    }
    return null;
  })();

  /**
   * One error handler for both transfer mutations.
   *
   * These were two byte-identical ladders, one per mutation. Every code added since has
   * had to be added twice, and the codes below make five more — which is five more
   * chances for the internal and external flows to start disagreeing about what a
   * refusal means. The behaviour is unchanged; it is declared once.
   */
  const handleTransferError = useCallback(
    (e: any) => {
      if (e instanceof ApiError && e.code === "DUPLICATE_TRANSACTION") {
        setShowDuplicateModal(true);
        setStep("review");
        return;
      }
      // The first submission is still in flight. Sending again is exactly what
      // must not happen, so the customer is held on the processing view rather
      // than handed back a button to press.
      if (e instanceof ApiError && e.code === "REQUEST_IN_PROGRESS") {
        toast({
          title: "Still processing",
          description: "This transfer is already going through. Check your transaction history in a moment.",
        });
        setStep("review");
        return;
      }
      // The provider outcome is unknown, so the money may have moved. Offering a
      // retry here is how a customer gets debited twice.
      if (e instanceof ApiError && e.code === "PAYMENT_OUTCOME_UNCONFIRMED") {
        toast({
          title: "Awaiting confirmation",
          description: toUserMessage(e, "transfer"),
          variant: "destructive",
        });
        setStep("review");
        return;
      }
      /*
       * The mirror image of PAYMENT_OUTCOME_UNCONFIRMED above, and it must not be
       * worded like it.
       *
       * The provider refused the request outright — it never created a transaction,
       * and a status query confirmed the transfer does not exist there. So nothing
       * moved, the debit is queued to be returned, and the customer needs to hear
       * that plainly rather than being told we are still checking. Telling them to
       * watch their history would send them looking for a transfer that is never
       * going to appear.
       *
       * The payment key is dropped deliberately. Retrying with the same key replays
       * this same refusal for ever, because the backend has settled that key. A
       * genuine second attempt is a NEW payment and gets a new key — the same rule
       * `resetForm` states for "Send again".
       */
      if (e instanceof ApiError && e.code === "TRANSFER_NOT_SENT") {
        paymentKeyRef.current = null;
        setStep("review");
        toast({
          title: "Transfer not sent",
          description: toUserMessage(e, "transfer"),
          variant: "destructive",
        });
        return;
      }

      if (e instanceof ApiError && e.code === "WRONG_PIN") {
        setPinError(e.message);
        setPinAttemptsLeft((e as any).data?.attemptsLeft ?? null);
        setStep("pin");
        return;
      }
      if (e instanceof ApiError && e.code === "ACCOUNT_LOCKED") {
        setStep("review");
        return;
      }

      /*
       * The backend has determined — from our own account mapping, not from
       * anything this form sent — that the destination is a PulsePay customer.
       * This should already be impossible to reach: resolve-account routes a
       * PulsePay match to the internal flow before this mutation is ever built.
       * It stays reachable in principle (a saved external beneficiary whose
       * account has since become one of ours, a slow submit racing a lookup),
       * so it is handled by actually switching flow rather than surfacing a
       * confusing failure for what is, from the customer's side, a successful
       * transfer waiting to happen.
       */
      if (e instanceof ApiError && e.code === "ACCOUNT_IS_INTERNAL") {
        const toUserId = (e as any).data?.toUserId;
        if (toUserId) {
          setTransferType("internal");
          setResolvedUser({
            userId: toUserId,
            firstName: null,
            lastName: null,
            accountName: verifiedAccount?.accountName || accountNumber,
            accountNumber,
            bankName: "PulsePay",
          });
          setInternalAccountNumber(accountNumber);
          setInternalAmount(externalAmount);
          setInternalNote(narration);
        }
        setStep("review");
        toast({
          title: "This is a PulsePay account",
          description: "We've switched this to a PulsePay transfer — it's instant and free. Please confirm again.",
        });
        return;
      }

      /*
       * The session has been idle too long to authorise a payment. Send the customer
       * back to the PIN step rather than reporting a failure: re-entering the PIN is
       * exactly what the server is asking for, and the retry then succeeds.
       */
      if (e instanceof ApiError && e.code === "STEP_UP_REQUIRED") {
        setPinError("You have been away for a few minutes. Confirm your PIN to continue.");
        setPinAttemptsLeft(null);
        setStep("pin");
        return;
      }

      /*
       * Categorical refusals: a PIN restriction, a cool-off hold after a credential
       * change, or a velocity cap. None of them is fixable by editing the amount, so
       * the customer is returned to the review step with the server's explanation —
       * which already says what is paused, for how long, and what still works.
       */
      if (
        e instanceof ApiError &&
        (e.code === "TRANSFERS_RESTRICTED" ||
          e.code === "TRANSFER_HOLD_ACTIVE" ||
          e.code?.startsWith("VELOCITY_"))
      ) {
        setStep("review");
        toast({
          title:
            e.code === "TRANSFER_HOLD_ACTIVE"
              ? "Transfers paused"
              : e.code === "TRANSFERS_RESTRICTED"
                ? "Money out is paused"
                : "Too many payments",
          description: toUserMessage(e, "transfer"),
          variant: "destructive",
        });
        return;
      }

      setStep("review");
      toast({ title: "Transfer failed", description: toUserMessage(e, "transfer"), variant: "destructive" });
    },
    [toast],
  );

  const internalTransferMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/transfers/internal", data, {
        idempotencyKey: paymentKeyRef.current ?? undefined,
      });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      const receipt = data.receipt;
      setReceiptData({
        status: "success",
        type: "internal",
        amount: parseFloat(String(internalAmount).replace(/,/g, "")),
        fee: 0,
        reference: receipt?.reference ?? `PP-INT-${Date.now()}`,
        timestamp: receipt?.timestamp ?? new Date().toISOString(),
        recipientName: resolvedUser?.accountName || "Recipient",
        recipientBank: "PulsePay Wallet",
        narration: internalNote || undefined,
        onDone: () => { resetForm(); navigate("/dashboard"); },
        onSendAgain: () => { resetForm(); },
      });
      setStep("result");
    },
    onError: handleTransferError,
  });

  const externalTransferMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/transfers/external", data, {
        idempotencyKey: paymentKeyRef.current ?? undefined,
      });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transfers/history"] });
      const receipt = data.receipt;
      const completed = data.status === "completed" && data.success === true;
      const pending = !completed;
      setReceiptData({
        status: pending ? "pending" : "success",
        type: "external",
        amount: parseFloat(String(externalAmount).replace(/,/g, "")),
        fee: feePreview?.fee ?? 0,
        // The server always supplies the PulsePay reference recognised by 9PSB. If an older or
        // malformed response omits it, say so rather than inventing a timestamp-based payment id.
        reference: receipt?.reference ?? "Unavailable",
        timestamp: receipt?.timestamp ?? new Date().toISOString(),
        recipientName: verifiedAccount?.accountName || accountNumber,
        recipientAccount: accountNumber,
        recipientBank: selectedBankName,
        narration: narration || undefined,
        onDone: () => { resetForm(); navigate("/dashboard"); },
        ...(pending ? {} : { onSendAgain: () => { resetForm(); } }),
      });
      setStep("result");
    },
    onError: handleTransferError,
  });

  function resetForm() {
    // A new key next time: 'Send again' is a new payment, not a retry.
    paymentKeyRef.current = null;
    setStep("type");
    setTransferType("internal");
    setInternalAccountNumber("");
    setResolvedUser(null);
    setInternalSwitchNotice(null);
    setInternalAmount("");
    setInternalNote("");
    setSelectedBank("");
    setSelectedBankName("");
    setAccountNumber("");
    setVerifiedAccount(null);
    setResolveNotice(null);
    setResolveError(null);
    setExternalAmount("");
    setNarration("");
    setBankSearch("");
    setFeePreview(null);
    setPinError(null);
    setPinAttemptsLeft(null);
    setReceiptData(null);
  }

  /**
   * Idempotency key for the payment currently being confirmed.
   *
   * Minted once when the customer commits to a specific recipient and amount (on
   * entering Review), NOT per submit. That is the whole point: a double-tap, a
   * retry after a timeout, or a resubmitted PIN all reuse this key and the server
   * collapses them onto one payment. Minting per submit would give each attempt a
   * fresh key and the customer would be debited twice.
   *
   * Re-minted on every entry to Review so that editing the amount or recipient
   * produces a genuinely new payment rather than colliding with the previous key.
   * Cleared on reset so "Send again" is a new payment, not a replay.
   */
  const paymentKeyRef = useRef<string | null>(null);

  /**
   * The single back affordance for this screen, handed to `Layout`.
   *
   * This page used to render its own "Back" button under the shell header's
   * chevron, so a customer on "Send money" saw two back controls stacked one
   * above the other — the reported bug. The shell already draws a chevron; what
   * it could not know is that this screen navigates within itself using step
   * state rather than the router, which is exactly what `Layout`'s `onBack` prop
   * exists for.
   *
   * At the first step there is no earlier step to return to, so it falls through
   * to browser history — otherwise the chevron would look present but do nothing.
   */
  function goBack() {
    const stepOrder: TransferStep[] = ["type", "recipient", "amount", "review"];
    const idx = stepOrder.indexOf(step);
    if (idx > 0) {
      setStep(stepOrder[idx - 1]);
      return;
    }
    window.history.back();
  }

  function handleConfirmTransfer() {
    if (!(user as any)?.pinReady) {
      setShowPinSetup(true);
    } else {
      setPinError(null);
      setStep("pin");
    }
  }

  /**
   * Submit the transfer, authorised by EITHER a typed PIN or a passkey grant
   * nonce — mirroring mobile's `send-internal.tsx` / `send-external.tsx`
   * handlers, which accept the identical either/or from `PinStepUp`.
   */
  function submitTransfer(pin?: string, webauthnAuthorization?: string) {
    setStep("processing");
    if (transferType === "internal") {
      internalTransferMutation.mutate({
        toUserId: resolvedUser!.userId,
        amount: parseFloat(internalAmount),
        note: internalNote,
        type: "internal",
        ...(pin ? { pin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
      });
    } else {
      externalTransferMutation.mutate({
        bankCode: selectedBank,
        bankName: selectedBankName,
        accountNumber,
        accountName: verifiedAccount!.accountName,
        amount: parseFloat(externalAmount),
        narration,
        type: "external",
        ...(pin ? { pin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
      });
    }
  }

  const numericAmount = transferType === "internal"
    ? parseFloat(internalAmount) || 0
    : parseFloat(externalAmount) || 0;
  const fee = transferType === "external" ? (feePreview?.fee ?? 0) : 0;
  const totalDebit = numericAmount + fee;
  const insufficient = numericAmount > 0 && totalDebit > balance;

  // ---- STEP: RESULT ----
  if (step === "result" && receiptData) {
    return (
      <Layout>
        <UnifiedReceipt {...receiptData} />
      </Layout>
    );
  }

  // ---- STEP: PROCESSING ----
  if (step === "processing") {
    return (
      <Layout>
        <div className="max-w-md mx-auto flex flex-col items-center justify-center min-h-[60vh] gap-6">
          <div className="relative">
            <div className="w-20 h-20 rounded-full bg-primary/10 flex items-center justify-center">
              <Loader2 className="w-10 h-10 text-primary animate-spin" />
            </div>
            <div className="absolute inset-0 rounded-full border-2 border-primary/30 animate-ping" style={{ animationDuration: "1.5s" }} />
          </div>
          <div className="text-center space-y-2">
            <p className="text-lg font-bold text-foreground">Processing Transfer</p>
            <p className="text-sm text-muted-foreground">Please wait while we send your money...</p>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    /* The shell header's chevron IS this screen's back button — see goBack(). */
    <Layout onBack={goBack}>
      <div className="max-w-md mx-auto pb-10">

        {/*
          Tell the customer BEFORE they fill in a transfer.
          
          Without this the only way to discover a PIN restriction or a cool-off hold is
          to choose a recipient, type an amount, confirm, enter a PIN and then be
          refused — which reads as a broken app rather than a security measure. Both
          states arrive on GET /api/auth/user.
        */}
        {step === "type" && moneyOutBlock && (
          <div
            className="mb-5 p-4 rounded-lg bg-warning-surface border border-warning/30"
            role="status"
            data-testid="banner-transfer-restricted"
          >
            <p className="text-sm font-semibold text-warning mb-1">{moneyOutBlock.title}</p>
            <p className="text-xs text-warning/80">{moneyOutBlock.message}</p>
          </div>
        )}

        {/* STEP: TYPE SELECTION */}
        {step === "type" && (
          <div className="space-y-6">
            <div>
              <h1 className="text-2xl font-bold">Send Money</h1>
              <p className="text-sm text-muted-foreground mt-0.5">Choose how you want to send</p>
            </div>

            <div className="space-y-3">
              <button
                onClick={() => { setTransferType("internal"); setStep("recipient"); }}
                className="w-full p-5 rounded-2xl border-2 border-border/50 bg-card hover:border-primary/40 hover:shadow-md transition-all active:scale-[0.98] text-left"
              >
                <div className="flex items-start gap-4">
                  <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center shrink-0">
                    <Users className="w-6 h-6 text-primary" />
                  </div>
                  <div className="flex-1">
                    <p className="font-bold text-foreground">PulsePay Transfer</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Send to any PulsePay user instantly</p>
                    <p className="text-xs text-success font-semibold mt-2">Free - No charges</p>
                  </div>
                  <ArrowRight className="w-5 h-5 text-muted-foreground mt-1 shrink-0" />
                </div>
              </button>

              <button
                onClick={() => { setTransferType("external"); setStep("recipient"); }}
                className="w-full p-5 rounded-2xl border-2 border-border/50 bg-card hover:border-primary/40 hover:shadow-md transition-all active:scale-[0.98] text-left"
              >
                <div className="flex items-start gap-4">
                  <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center shrink-0">
                    <Building2 className="w-6 h-6 text-primary" />
                  </div>
                  <div className="flex-1">
                    <p className="font-bold text-foreground">Bank Transfer</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Send to any Nigerian bank account</p>
                    {/*
                      No fee wording here on purpose.
                      "Fee applies based on amount" told the customer nothing they
                      could act on, and there is no amount yet at this step. The
                      real, server-computed charge is shown on the amount screen
                      from /api/pricing/fee-preview, and again on the confirmation
                      screen, so the number the customer sees is always the number
                      they will be charged.
                    */}
                  </div>
                  <ArrowRight className="w-5 h-5 text-muted-foreground mt-1 shrink-0" />
                </div>
              </button>
            </div>
          </div>
        )}

        {/* STEP: RECIPIENT */}
        {step === "recipient" && transferType === "internal" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">PulsePay Transfer</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Enter recipient account number</p>
            </div>

            {/* Recent PulsePay Contacts */}
            {(() => {
              const internalBens = internalBeneficiaries;
              if (internalBens.length === 0) return null;
              return (
                <div className="space-y-3">
                  <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest">Recent</p>
                  <div className="flex gap-3 overflow-x-auto pb-2 -mx-1 px-1 scrollbar-hide">
                    {internalBens.slice(0, 10).map((b) => {
                      const colors = getAvatarColor(b.recipientAccountName);
                      const parts = b.recipientAccountName.trim().split(" ");
                      const first = parts[0] || "?";
                      const initials = parts.length > 1 ? (first[0] + (parts[parts.length-1]?.[0] || "")).toUpperCase() : first[0].toUpperCase();
                      const isSelected = internalAccountNumber === b.recipientAccountNumber && resolvedUser;
                      return (
                        <button
                          key={b.recipientAccountNumber}
                          type="button"
                          onClick={() => selectInternalBeneficiary(b)}
                          className="flex flex-col items-center gap-1.5 shrink-0 w-16 group"
                        >
                          <div
                            className={`w-[52px] h-[52px] rounded-2xl flex items-center justify-center text-base font-bold transition-all shadow-sm ${
                              isSelected ? "ring-2 ring-primary scale-105" : "group-hover:scale-105 group-hover:shadow-md"
                            }`}
                            style={{ backgroundColor: colors.bg, color: colors.text }}
                          >
                            {initials}
                          </div>
                          <p className="text-micro font-semibold text-center leading-tight w-full truncate text-foreground">{first}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* Account number input */}
            {!resolvedUser ? (
              <div className="space-y-2">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Account Number</Label>
                <div className="relative">
                  <Input
                    placeholder="Enter 10-digit account number"
                    maxLength={10}
                    value={internalAccountNumber}
                    onChange={(e) => {
                      setInternalAccountNumber(e.target.value.replace(/\D/g, ""));
                      // A different number is a different recipient; the note about
                      // the account we switched from no longer describes it.
                      setInternalSwitchNotice(null);
                    }}
                    className="h-12 text-base pr-10 rounded-xl border-border/60 focus:border-primary"
                    data-testid="input-internal-account-number"
                  />
                  {lookupMutation.isPending ? (
                    <div className="absolute right-3 top-1/2 -translate-y-1/2">
                      <Loader2 className="w-4 h-4 animate-spin text-primary" />
                    </div>
                  ) : internalAccountNumber.length === 10 && resolvedUser ? (
                    <div className="absolute right-3 top-1/2 -translate-y-1/2">
                      <CheckCircle2 className="w-4 h-4 text-success" />
                    </div>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">{internalAccountNumber.length}/10</p>
              </div>
            ) : (
              <div className="rounded-2xl bg-primary/5 border border-primary/20 p-4 flex items-center gap-3">
                <div
                  className="w-12 h-12 rounded-xl flex items-center justify-center font-bold text-sm shrink-0"
                  style={{ backgroundColor: getAvatarColor(resolvedUser.accountName).bg, color: getAvatarColor(resolvedUser.accountName).text }}
                >
                  {((resolvedUser.firstName?.[0] || resolvedUser.accountName?.[0]) ?? "U").toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-sm truncate">
                    {resolvedUser.firstName && resolvedUser.lastName ? `${resolvedUser.firstName} ${resolvedUser.lastName}` : resolvedUser.accountName}
                  </p>
                  <p className="text-xs text-muted-foreground">{resolvedUser.accountNumber} - PulsePay</p>
                </div>
                <button onClick={() => { setResolvedUser(null); setInternalAccountNumber(""); setInternalSwitchNotice(null); }} className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/*
              Shown here because this is where the customer lands.
              
              Typing a PulsePay account number on the Bank Transfer screen switches
              the flow to this one automatically, so the explanation has to appear
              on THIS step — rendered only on the external step, the sentence
              explaining the switch was never on screen when the switch happened.
            */}
            {resolvedUser && internalSwitchNotice && (
              <p className="text-xs text-success font-medium" data-testid="text-internal-switch-notice">
                {internalSwitchNotice}
              </p>
            )}

            {resolvedUser && (
              <Button
                className="w-full h-12 rounded-xl font-bold"
                onClick={() => setStep("amount")}
              >
                Continue <ArrowRight className="w-4 h-4 ml-2" />
              </Button>
            )}
          </div>
        )}

        {step === "recipient" && transferType === "external" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Bank Transfer</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Enter bank account details</p>
            </div>

            {/* Recent Recipients */}
            {(() => {
              /*
               * Reads the memo. This previously declared a local const of the SAME NAME,
               * which shadowed it — so the memo would have been silently bypassed here
               * while appearing to be in use, and the list walked again on every render.
               */
              if (externalBeneficiaries.length === 0) return null;
              return (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Recent Recipients</p>
                    {externalBeneficiaries.length > 6 && (
                      <button
                        type="button"
                        onClick={() => { setShowAllBeneficiaries(!showAllBeneficiaries); setBeneficiarySearch(""); }}
                        className="flex items-center gap-1 text-xs text-primary font-medium hover:underline"
                      >
                        {showAllBeneficiaries ? <><ChevronUp className="w-3 h-3" />Less</> : <><ChevronDown className="w-3 h-3" />All</>}
                      </button>
                    )}
                  </div>

                  {/* Avatar row */}
                  {!showAllBeneficiaries && (
                    <div className="flex gap-4 overflow-x-auto pb-1 -mx-1 px-1 scrollbar-hide">
                      {externalBeneficiaries.slice(0, 8).map((b) => {
                        const colors = getAvatarColor(b.recipientAccountName);
                        const firstName = b.recipientAccountName.split(" ")[0] || b.recipientAccountName;
                        return (
                          <button
                            key={b.recipientAccountNumber}
                            type="button"
                            onClick={() => selectBeneficiary(b)}
                            className="flex flex-col items-center gap-1.5 shrink-0 w-14 group"
                          >
                            {/*
                              The bank tile badges the avatar rather than sitting under it as text.
                              Two names stacked under a 48px circle — the person's and the bank's —
                              is what made this strip hard to scan, and the bank is the part a
                              customer checks at a glance.
                            */}
                            <span className="relative">
                              <span
                                className="w-12 h-12 rounded-full flex items-center justify-center text-base font-bold shadow-md ring-2 ring-transparent group-hover:ring-primary/30 transition-all"
                                style={{ backgroundColor: colors.bg, color: colors.text }}
                              >
                                {(firstName[0] ?? "?").toUpperCase()}
                              </span>
                              {/*
                                Named, not decorative: nothing else in this tile says which bank,
                                so without the label the only cue is a colour.
                              */}
                              <BankLogo
                                code={b.recipientBankCode}
                                name={b.recipientBankName}
                                size="sm"
                                className="absolute -bottom-1 -right-1 ring-2 ring-card"
                              />
                            </span>
                            <p className="text-micro font-medium text-center leading-tight w-full truncate text-foreground">{firstName}</p>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* Expanded searchable list */}
                  {showAllBeneficiaries && (
                    <div className="space-y-2">
                      <div className="relative">
                        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                        <input
                          className="w-full pl-8 pr-3 py-2 text-sm rounded-lg border border-border bg-background focus:outline-none focus:ring-1 focus:ring-primary/40"
                          placeholder="Search by name or account number..."
                          value={beneficiarySearch}
                          onChange={(e) => setBeneficiarySearch(e.target.value)}
                        />
                      </div>
                      <div className="max-h-52 overflow-y-auto space-y-1.5 rounded-lg border border-border/50 p-1.5 bg-muted/20">
                        {externalBeneficiaries
                          .filter((b) => {
                            const q = beneficiarySearch.toLowerCase();
                            return !q || b.recipientAccountName.toLowerCase().includes(q) || b.recipientAccountNumber.includes(q) || b.recipientBankName.toLowerCase().includes(q);
                          })
                          .map((b) => {
                            const colors = getAvatarColor(b.recipientAccountName);
                            return (
                              <button
                                key={b.recipientAccountNumber}
                                type="button"
                                onClick={() => { selectBeneficiary(b); setShowAllBeneficiaries(false); }}
                                className="w-full flex items-center gap-3 p-2.5 rounded-lg hover:bg-primary/5 hover:border-primary/20 border border-transparent transition-colors text-left"
                              >
                                <div
                                  className="w-9 h-9 rounded-full flex items-center justify-center font-bold text-sm shrink-0"
                                  style={{ backgroundColor: colors.bg, color: colors.text }}
                                >
                                  {(b.recipientAccountName.split(" ")[0]?.[0] ?? "?").toUpperCase()}
                                </div>
                                <div className="min-w-0 flex-1">
                                  <p className="text-sm font-semibold truncate">{b.recipientAccountName}</p>
                                  <p className="text-xs text-muted-foreground flex items-center gap-1.5 min-w-0">
                                    <BankLogo
                                      code={b.recipientBankCode}
                                      name={b.recipientBankName}
                                      size="sm"
                                      decorative
                                    />
                                    <span className="truncate">{b.recipientBankName} - {b.recipientAccountNumber}</span>
                                  </p>
                                </div>
                                <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                              </button>
                            );
                          })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Account number */}
            <div className="space-y-1">
              <Label>Account Number</Label>
              <div className="relative">
                <Input
                  placeholder="10-digit account number"
                  maxLength={10}
                  value={accountNumber}
                  onChange={(e) => {
                    const val = e.target.value.replace(/\D/g, "");
                    setAccountNumber(val);
                    setVerifiedAccount(null);
                    /*
                     * `externalBeneficiaries` is memoised, but the match has to be
                     * computed here against `val` rather than read from
                     * `accountNumberMatches`: that memo depends on `accountNumber`, and
                     * this handler runs BEFORE the state update it just queued has been
                     * applied. Reading the memo would decide the dropdown from the
                     * previous keystroke — off by one character, every character.
                     */
                    if (val.length >= 3) {
                      const matches = externalBeneficiaries.filter(b => b.recipientAccountNumber.startsWith(val));
                      setShowAccountSuggestions(matches.length > 0);
                      if (val.length === 10) {
                        const exact = matches.find(b => b.recipientAccountNumber === val);
                        if (exact) { selectBeneficiary(exact); setShowAccountSuggestions(false); }
                      }
                    } else {
                      setShowAccountSuggestions(false);
                    }
                  }}
                  onFocus={() => {
                    // Safe to read the memo here: focus does not change accountNumber, so
                    // it already reflects what is in the field.
                    setShowAccountSuggestions(accountNumberMatches.length > 0);
                  }}
                  onBlur={() => setTimeout(() => setShowAccountSuggestions(false), 150)}
                  data-testid="input-external-account-number"
                />
                {resolveMutation.isPending && (
                  <div className="absolute right-3 top-1/2 -translate-y-1/2">
                    <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                  </div>
                )}
                {!resolveMutation.isPending && verifiedAccount && (
                  <div className="absolute right-3 top-1/2 -translate-y-1/2">
                    <CheckCircle2 className="w-4 h-4 text-success" />
                  </div>
                )}

                {/* Autocomplete dropdown */}
                {showAccountSuggestions && (
                  <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-background border border-border rounded-xl shadow-lg overflow-hidden">
                    {accountNumberMatches
                      .slice(0, 5)
                      .map(b => {
                        const colors = getAvatarColor(b.recipientAccountName);
                        const firstName = b.recipientAccountName.split(" ")[0] || b.recipientAccountName;
                        return (
                          <button
                            key={b.recipientAccountNumber}
                            type="button"
                            onMouseDown={(e) => { e.preventDefault(); selectBeneficiary(b); setShowAccountSuggestions(false); }}
                            className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-muted/50 transition-colors text-left border-b border-border/30 last:border-0"
                          >
                            <div
                              className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold shrink-0"
                              style={{ backgroundColor: colors.bg, color: colors.text }}
                            >
                              {(firstName[0] ?? "?").toUpperCase()}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-semibold truncate">{b.recipientAccountName}</p>
                              <p className="text-xs text-muted-foreground">{b.recipientBankName} - {b.recipientAccountNumber}</p>
                            </div>
                            <CheckCircle2 className="w-3.5 h-3.5 text-primary shrink-0" />
                          </button>
                        );
                      })}
                  </div>
                )}
              </div>
              {/*
                The three states of an automatic lookup, each said out loud.

                A silent field is the failure mode this replaces: the enquiry runs
                on its own now, so the customer needs to be told it is running,
                what it found, or why it did not finish — otherwise an absent
                account name is indistinguishable from an app that has stopped.
              */}
              {resolveMutation.isPending && (
                <p
                  className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
                  role="status"
                  data-testid="text-resolving-account"
                >
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Checking account name…
                </p>
              )}
              {!resolveMutation.isPending && verifiedAccount && (
                <p className="text-xs text-success font-medium flex items-center gap-1 mt-1" data-testid="text-resolved-account-name">
                  <CheckCircle2 className="w-3 h-3" />{verifiedAccount.accountName}
                </p>
              )}
              {/* No bank chosen yet: say what is still needed, and nothing about
                  what the account is not. */}
              {!verifiedAccount && !resolveError && resolveNotice && !resolveMutation.isPending && (
                <p className="text-xs text-muted-foreground mt-1">{resolveNotice}</p>
              )}
              {/* The lookup failed. The customer keeps the reason and a retry —
                  never a dead form with no account name and no explanation. */}
              {!resolveMutation.isPending && resolveError && (
                <div
                  className="mt-1.5 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-surface px-2.5 py-2"
                  role="alert"
                  data-testid="banner-resolve-failed"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-foreground">{resolveError}</p>
                    <button
                      type="button"
                      onClick={retryResolve}
                      className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                      data-testid="btn-retry-resolve"
                    >
                      <RotateCcw className="h-3 w-3" /> Try again
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Bank selector */}
            <div className="space-y-1">
              <Label>Bank</Label>
              {banksLoading ? (
                <Skeleton className="h-10 w-full" />
              ) : banksError ? (
                <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  <span>Couldn't load banks.</span>
                  <button type="button" onClick={() => refetchBanks()} className="font-medium underline underline-offset-2">Retry</button>
                </div>
              ) : (
                <div className="relative">
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
                    {/*
                      A chosen bank is shown through this input's placeholder, so the
                      placeholder has to stop looking like one. Muted grey text reads as
                      "nothing selected yet", which made a screen with a perfectly good
                      bank selected indistinguishable from one where the customer had
                      only typed into the search box — the ambiguity that made this bug
                      hard to report. Same slot, rendered as an answer once there is one.
                    */}
                    <input
                      type="text"
                      placeholder={selectedBankName || "Search bank..."}
                      value={bankSearch}
                      onChange={(e) => { setBankSearch(e.target.value); setShowBankDropdown(true); }}
                      onFocus={() => setShowBankDropdown(true)}
                      onBlur={() => setTimeout(() => setShowBankDropdown(false), 200)}
                      className={`w-full pl-9 pr-4 py-3 rounded-xl border border-border/60 bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary ${
                        selectedBankName && !bankSearch ? "placeholder:text-foreground placeholder:font-medium" : ""
                      }`}
                    />
                    {selectedBankName && !bankSearch && (
                      <button type="button" onClick={() => { setSelectedBank(""); setSelectedBankName(""); setBankSearch(""); setVerifiedAccount(null); }}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  {showBankDropdown && (
                    <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-background border border-border rounded-xl shadow-xl overflow-hidden max-h-56 overflow-y-auto">
                      {filteredBanks
                        .map((b) => (
                          <button
                            key={b.code}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setSelectedBank(b.code);
                              setSelectedBankName(b.name);
                              setBankSearch("");
                              setShowBankDropdown(false);
                              setVerifiedAccount(null);
                            }}
                            className={`w-full text-left px-4 py-2.5 text-sm hover:bg-muted/60 transition-colors flex items-center gap-3 ${selectedBank === b.code ? "bg-primary/5 font-semibold text-primary" : ""}`}
                          >
                            {/*
                              Decorative: the bank's name is right beside it, and announcing the
                              tile too would make a screen reader read every row of a long list
                              twice.
                            */}
                            <BankLogo code={b.code} name={b.name} size="sm" decorative />
                            <span className="min-w-0 flex-1 truncate">{b.name}</span>
                            {selectedBank === b.code && <CheckCircle2 className="w-4 h-4 text-primary shrink-0" />}
                          </button>
                        ))}
                      {filteredBanks.length === 0 && (
                        <p className="text-sm text-muted-foreground text-center py-4">No banks match &quot;{bankSearch}&quot;</p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {verifiedAccount && (
              <Button
                className="w-full h-12 rounded-xl font-bold"
                onClick={() => setStep("amount")}
              >
                Continue <ArrowRight className="w-4 h-4 ml-2" />
              </Button>
            )}
          </div>
        )}

        {/* STEP: AMOUNT */}
        {step === "amount" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Enter Amount</h2>
              <p className="text-sm text-muted-foreground mt-0.5">
                Balance: ₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
              </p>
            </div>

            <div className="space-y-2">
              <div className="relative flex items-center">
                <span className="absolute left-3 text-2xl font-bold text-muted-foreground pointer-events-none select-none">₦</span>
                <input
                  type="text"
                  inputMode="numeric"
                  placeholder="0"
                  autoComplete="off"
                  value={
                    transferType === "internal"
                      ? (internalAmount ? Number(internalAmount.replace(/,/g, "")).toLocaleString("en-NG") : "")
                      : (externalAmount ? Number(externalAmount.replace(/,/g, "")).toLocaleString("en-NG") : "")
                  }
                  onChange={(e) => {
                    const raw = e.target.value.replace(/,/g, "").replace(/[^0-9]/g, "");
                    if (transferType === "internal") setInternalAmount(raw);
                    else setExternalAmount(raw);
                  }}
                  className="w-full h-16 text-3xl font-bold pl-10 pr-4 rounded-xl border border-border/60 bg-background focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary tracking-tight"
                  data-testid="input-amount"
                />
              </div>

              {/* Quick amount chips */}
              <div className="flex gap-2 flex-wrap">
                {[500, 1000, 2000, 5000, 10000, 20000].map(amt => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => {
                      if (transferType === "internal") setInternalAmount(String(amt));
                      else setExternalAmount(String(amt));
                    }}
                    className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors ${
                      numericAmount === amt ? "bg-primary-fill text-primary-foreground border-primary" : "border-border/60 hover:bg-accent hover:border-primary/40"
                    }`}
                  >
                    ₦{amt.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>

            {/* Fee preview for external */}
            {transferType === "external" && feePreview && numericAmount > 0 && (
              <div className={`flex items-center justify-between rounded-xl px-3 py-2 text-xs ${feePreview.feeType === "token" ? "bg-success-surface border border-success/20 text-success" : "bg-muted border border-border/60 text-muted-foreground"}`}>
                <span>{feePreview.tierLabel} - {feePreview.feeType === "token" ? "Token applied" : "Transfer fee"}</span>
                <span className="font-semibold">
                  {feePreview.fee === 0 ? "Free" : `₦${feePreview.fee.toLocaleString()}`}
                  {feePreview.feeType === "token" && feePreview.tokensRemaining > 0 && <span className="ml-1 opacity-70">({feePreview.tokensRemaining} left)</span>}
                </span>
              </div>
            )}

            {/* Note/Narration */}
            {transferType === "internal" && (
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Note (optional)</Label>
                <Input
                  placeholder="e.g. Rent, Food, Gift"
                  value={internalNote}
                  onChange={(e) => setInternalNote(e.target.value)}
                  className="h-11 rounded-xl border-border/60"
                />
              </div>
            )}
            {transferType === "external" && (
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Narration (optional)</Label>
                <Input
                  placeholder="e.g. Rent payment"
                  value={narration}
                  onChange={(e) => setNarration(e.target.value)}
                  className="h-11 rounded-xl border-border/60"
                />
              </div>
            )}

            {/* Summary */}
            {numericAmount > 0 && (
              <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Amount</span>
                  <span className="font-semibold">₦{numericAmount.toLocaleString()}</span>
                </div>
                {fee > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Fee</span>
                    <span className="font-semibold">₦{fee.toLocaleString()}</span>
                  </div>
                )}
                <div className="border-t border-border/50 pt-2 flex justify-between">
                  <span className="font-bold text-foreground">Total</span>
                  <span className="font-bold text-lg text-primary">₦{totalDebit.toLocaleString()}</span>
                </div>
                {insufficient && <p className="text-xs text-destructive font-medium">Insufficient balance</p>}
              </div>
            )}

            <Button
              className="w-full h-12 rounded-xl font-bold"
              disabled={insufficient || numericAmount <= 0 || (transferType === "external" && numericAmount < 100)}
              onClick={() => {
                paymentKeyRef.current = newIdempotencyKey();
                setStep("review");
              }}
            >
              Continue to Review <ArrowRight className="w-4 h-4 ml-2" />
            </Button>
          </div>
        )}

        {/* STEP: REVIEW */}
        {step === "review" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Review Transfer</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Please confirm the details below</p>
            </div>

            <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
              {/* Transfer type badge */}
              <div className="px-5 py-3 border-b border-border/40 flex items-center gap-2">
                <ArrowLeftRight className="w-4 h-4 text-primary" />
                <span className="text-sm font-bold text-foreground">
                  {transferType === "internal" ? "PulsePay Transfer" : "Bank Transfer"}
                </span>
              </div>

              <div className="px-5 py-4 space-y-3.5">
                {/* Recipient */}
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Recipient</span>
                  <span className="text-sm font-semibold text-right text-foreground">
                    {transferType === "internal"
                      ? (resolvedUser?.firstName && resolvedUser?.lastName ? `${resolvedUser.firstName} ${resolvedUser.lastName}` : resolvedUser?.accountName)
                      : verifiedAccount?.accountName}
                  </span>
                </div>

                {/* Account details */}
                {transferType === "internal" && resolvedUser && (
                  <div className="flex items-start justify-between gap-4">
                    <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Account</span>
                    <span className="text-sm font-semibold text-right text-foreground">{resolvedUser.accountNumber} - PulsePay</span>
                  </div>
                )}
                {transferType === "external" && (
                  <>
                    <div className="flex items-start justify-between gap-4">
                      <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Bank</span>
                      {/*
                        The confirmation step is the last chance to notice the wrong bank, so the
                        tile is worth the room here. `selectedBank` holds the code and was already
                        in state, unused by this row.
                      */}
                      <span className="flex items-center gap-2 min-w-0">
                        <BankLogo code={selectedBank} name={selectedBankName} size="sm" decorative />
                        <span className="text-sm font-semibold text-right text-foreground">{selectedBankName}</span>
                      </span>
                    </div>
                    <div className="flex items-start justify-between gap-4">
                      <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Account No.</span>
                      <span className="text-sm font-semibold text-right text-foreground">{accountNumber}</span>
                    </div>
                  </>
                )}

                {/* Amount breakdown */}
                <div className="border-t border-border/40 pt-3 space-y-2">
                  <div className="flex items-start justify-between gap-4">
                    <span className="text-xs text-muted-foreground shrink-0">Amount</span>
                    <span className="text-sm font-semibold text-foreground">₦{numericAmount.toLocaleString()}</span>
                  </div>
                  {fee > 0 && (
                    <div className="flex items-start justify-between gap-4">
                      <span className="text-xs text-muted-foreground shrink-0">Fee</span>
                      <span className="text-sm font-semibold text-foreground">₦{fee.toLocaleString()}</span>
                    </div>
                  )}
                  <div className="flex items-start justify-between gap-4 border-t border-border/40 pt-2">
                    <span className="text-xs font-bold text-foreground shrink-0">Total</span>
                    <span className="text-base font-black text-primary">₦{totalDebit.toLocaleString()}</span>
                  </div>
                </div>

                {/* Narration */}
                {(transferType === "internal" ? internalNote : narration) && (
                  <div className="flex items-start justify-between gap-4 border-t border-border/40 pt-3">
                    <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Note</span>
                    <span className="text-sm font-semibold text-right text-foreground">
                      {transferType === "internal" ? internalNote : narration}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <Button
              className="w-full h-14 rounded-2xl text-base font-bold"
              onClick={handleConfirmTransfer}
            >
              Confirm & Send ₦{numericAmount.toLocaleString()}
            </Button>
          </div>
        )}
      </div>

      {/* PIN Setup Modal */}
      {showPinSetup && (
        <PinSetupModal
          open={showPinSetup}
          hasPin={!!(user as any)?.pinReady}
          onClose={() => setShowPinSetup(false)}
          onSuccess={async () => {
            setShowPinSetup(false);
            setPinError(null);
            await new Promise(r => setTimeout(r, 300));
            setStep("pin");
          }}
        />
      )}

      {/* PIN Verify Modal */}
      {step === "pin" && (
        <PinVerifyModal
          open={true}
          onClose={() => { setStep("review"); setPinError(null); }}
          pinError={pinError}
          attemptsLeft={pinAttemptsLeft}
          onVerified={(pin) => submitTransfer(pin)}
          webauthnScope="transfer"
          onWebauthnAuthorized={(nonce) => submitTransfer(undefined, nonce)}
          loading={internalTransferMutation.isPending || externalTransferMutation.isPending}
        />
      )}

      <DuplicateTransactionModal
        open={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }}
      />
    </Layout>
  );
}
