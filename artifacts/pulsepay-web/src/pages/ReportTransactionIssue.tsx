import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Loader2 } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/lib/queryClient";
import { CreateTicket } from "@/features/support/CreateTicket";

/**
 * Report a problem with a specific transaction.
 *
 * Reached from the transaction detail screen, which passes the id in the query
 * string. The transaction is loaded here purely so the customer can see which
 * payment they are complaining about before they submit — the server attaches the
 * authoritative copy itself and re-checks ownership, so nothing here is trusted.
 */
export default function ReportTransactionIssue() {
  const [, navigate] = useLocation();
  const transactionId = Number(new URLSearchParams(window.location.search).get("transaction"));
  const valid = Number.isFinite(transactionId) && transactionId > 0;

  const { data: tx, isLoading } = useQuery<any>({
    queryKey: ["/api/transactions", transactionId],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/transactions/${transactionId}`);
      return await res.json();
    },
    enabled: valid,
  });

  if (!valid) {
    return (
      <Layout title="Report an issue">
        <div className="mx-auto max-w-lg space-y-4 py-12 text-center">
          <p className="text-body-strong text-foreground">We couldn't tell which transaction this is about</p>
          <Button onClick={() => navigate("/support")} data-testid="btn-report-fallback">
            Report an issue instead
          </Button>
        </div>
      </Layout>
    );
  }

  if (isLoading) {
    return (
      <Layout title="Report an issue">
        <div className="flex justify-center py-16">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </Layout>
    );
  }

  return (
    <Layout title="Report an issue">
      <CreateTicket
        transaction={{
          id: transactionId,
          reference: tx?.walletTransactionReference ?? tx?.referenceId ?? null,
          type: tx?.type ?? null,
          amount: tx?.amount ?? null,
          status: tx?.status ?? null,
        }}
        onCreated={() => {}}
        onCancel={() => navigate(`/transactions/${transactionId}`)}
      />
    </Layout>
  );
}
