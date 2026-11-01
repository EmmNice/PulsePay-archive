import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, Loader2, Search, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

interface CustomerMatch {
  userId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  accountNumber: string | null;
}

interface Category {
  id: string;
  label: string;
  issues: { id: string; label: string }[];
}

const PRIORITIES = [
  { id: "low", label: "Low" },
  { id: "normal", label: "Normal" },
  { id: "high", label: "High" },
  { id: "urgent", label: "Urgent" },
] as const;

const SELECT_CLASS =
  "h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * Opens a support case on a customer's behalf. The server emails the customer the reference and
 * puts the case in the Open queue, assigned to whoever opened it.
 */
export function NewSupportCaseDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (reference: string) => void;
}) {
  const { toast } = useToast();
  const [query, setQuery] = useState("");
  const [customer, setCustomer] = useState<CustomerMatch | null>(null);
  const [category, setCategory] = useState("");
  const [issueType, setIssueType] = useState("");
  const [priority, setPriority] = useState("normal");
  const [subject, setSubject] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCustomer(null);
    setCategory("");
    setIssueType("");
    setPriority("normal");
    setSubject("");
    setDescription("");
    setError(null);
  }, [open]);

  const q = useDebounced(query.trim(), 300);
  const searchQ = useQuery<{ matches: CustomerMatch[] }>({
    queryKey: ["/api/admin/customers/search", q],
    enabled: open && !customer && q.length >= 3,
    queryFn: async () => (await apiRequest("GET", `/api/admin/customers/search?q=${encodeURIComponent(q)}`)).json(),
  });

  const categoriesQ = useQuery<{ categories: Category[] }>({
    queryKey: ["/api/support/categories"],
    enabled: open,
    staleTime: 10 * 60_000,
  });
  const categories = categoriesQ.data?.categories ?? [];
  const issues = useMemo(() => categories.find((c) => c.id === category)?.issues ?? [], [categories, category]);

  const create = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/admin/support/tickets", {
        userId: customer?.userId,
        category,
        issueType,
        priority,
        subject: subject.trim(),
        description: description.trim(),
      });
      return (await res.json()) as { reference: string };
    },
    onSuccess: ({ reference }) => {
      toast({ title: `Case ${reference} opened`, description: "The customer has been emailed the reference." });
      onOpenChange(false);
      onCreated(reference);
    },
    onError: (e) => setError(e instanceof Error ? e.message : "Could not open the case."),
  });

  const ready =
    !!customer && !!category && !!issueType && subject.trim().length >= 3 && description.trim().length >= 10;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="dialog-new-support-case">
        <DialogHeader>
          <DialogTitle>New support case</DialogTitle>
          <DialogDescription>
            Open a case for a customer. They get an email with the reference, and another when it is resolved.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="space-y-2">
            <Label>Customer</Label>
            {customer ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-foreground">{customer.name || "Unnamed customer"}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {[customer.email, customer.phone, customer.accountNumber].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setCustomer(null)}
                  aria-label="Choose a different customer"
                  data-testid="button-new-case-change-customer"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ) : (
              <>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Name, email, phone or account number"
                    className="pl-9"
                    autoFocus
                    data-testid="input-new-case-customer"
                  />
                </div>
                {q.length >= 3 && (
                  <div className="max-h-48 overflow-y-auto rounded-lg border border-border">
                    {searchQ.isLoading ? (
                      <div className="flex justify-center py-4">
                        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
                      </div>
                    ) : (searchQ.data?.matches ?? []).length === 0 ? (
                      <p className="px-3 py-3 text-sm text-muted-foreground">No customer matches that.</p>
                    ) : (
                      (searchQ.data?.matches ?? []).map((m) => (
                        <button
                          key={m.userId}
                          type="button"
                          onClick={() => setCustomer(m)}
                          className="flex w-full items-center justify-between gap-3 border-b border-border px-3 py-2 text-left last:border-b-0 hover:bg-muted/50"
                          data-testid={`option-new-case-customer-${m.userId}`}
                        >
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium text-foreground">{m.name || "Unnamed customer"}</span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {[m.email, m.phone, m.accountNumber].filter(Boolean).join(" · ")}
                            </span>
                          </span>
                          <Check className="h-4 w-4 shrink-0 text-muted-foreground/40" />
                        </button>
                      ))
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="new-case-category">Category</Label>
              <select
                id="new-case-category"
                className={SELECT_CLASS}
                value={category}
                onChange={(e) => {
                  setCategory(e.target.value);
                  setIssueType("");
                }}
                data-testid="select-new-case-category"
              >
                <option value="">Choose…</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="new-case-issue">Issue</Label>
              <select
                id="new-case-issue"
                className={SELECT_CLASS}
                value={issueType}
                onChange={(e) => setIssueType(e.target.value)}
                disabled={!category}
                data-testid="select-new-case-issue"
              >
                <option value="">Choose…</option>
                {issues.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-2">
            <Label>Priority</Label>
            <div className="grid grid-cols-4 gap-1 rounded-lg bg-muted p-1">
              {PRIORITIES.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPriority(p.id)}
                  className={`rounded-md py-1.5 text-sm transition-colors ${
                    priority === p.id ? "bg-background font-semibold text-foreground shadow-sm" : "text-muted-foreground"
                  }`}
                  data-testid={`button-new-case-priority-${p.id}`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="new-case-subject">Subject</Label>
            <Input
              id="new-case-subject"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              maxLength={160}
              placeholder="For example: Airtime not delivered on 28 October"
              data-testid="input-new-case-subject"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="new-case-description">Details</Label>
            <Textarea
              id="new-case-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={4}
              maxLength={5000}
              placeholder="What the customer reported and what we will check. The customer sees this."
              data-testid="input-new-case-description"
            />
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              setError(null);
              create.mutate();
            }}
            disabled={!ready || create.isPending}
            data-testid="button-new-case-submit"
          >
            {create.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Open case
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
