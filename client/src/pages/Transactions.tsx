import { Layout } from "@/components/Layout";
import { useTransactions, useWallet } from "@/hooks/use-wallet";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { format } from "date-fns";
import { ArrowUpRight, ArrowDownLeft, Filter, Download } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function Transactions() {
  const { data: wallet } = useWallet();
  const { data: transactions, isLoading } = useTransactions();

  return (
    <Layout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-display font-bold">Transaction History</h1>
            <p className="text-muted-foreground">View details of all your past activity.</p>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" className="gap-2">
              <Filter className="w-4 h-4" />
              Filter
            </Button>
            <Button variant="outline" className="gap-2">
              <Download className="w-4 h-4" />
              Export
            </Button>
          </div>
        </div>

        <Card className="border-border/50 shadow-sm rounded-2xl overflow-hidden">
          <CardHeader className="bg-muted/30 border-b border-border/50">
            <div className="grid grid-cols-12 text-sm font-medium text-muted-foreground px-4">
              <div className="col-span-6 md:col-span-4">Transaction</div>
              <div className="col-span-3 md:col-span-3 hidden md:block">Date</div>
              <div className="col-span-3 md:col-span-3 hidden md:block">Status</div>
              <div className="col-span-6 md:col-span-2 text-right">Amount</div>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-border/50">
              {isLoading ? (
                [1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="p-4 flex flex-col gap-2">
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-4 w-2/3" />
                  </div>
                ))
              ) : transactions?.length === 0 ? (
                <div className="p-12 text-center text-muted-foreground">
                  No transactions found.
                </div>
              ) : (
                transactions?.map((t) => {
                  const isIncoming = t.toWalletId === wallet?.id;
                  
                  return (
                    <div key={t.id} className="grid grid-cols-12 items-center p-4 hover:bg-muted/30 transition-colors group">
                      <div className="col-span-6 md:col-span-4 flex items-center gap-4">
                        <div className={`
                          w-10 h-10 rounded-full flex items-center justify-center shrink-0
                          ${isIncoming 
                            ? "bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400" 
                            : "bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400"
                          }
                        `}>
                          {isIncoming ? <ArrowDownLeft className="w-5 h-5" /> : <ArrowUpRight className="w-5 h-5" />}
                        </div>
                        <div className="min-w-0">
                          <p className="font-semibold text-foreground truncate">
                            {t.note || (isIncoming ? "Received from User" : "Sent to User")}
                          </p>
                          <p className="text-xs text-muted-foreground capitalize md:hidden">
                             {format(new Date(t.createdAt!), "MMM d")} • {t.status}
                          </p>
                        </div>
                      </div>
                      
                      <div className="col-span-3 hidden md:block text-sm text-muted-foreground">
                        {format(new Date(t.createdAt!), "MMM d, yyyy • h:mm a")}
                      </div>
                      
                      <div className="col-span-3 hidden md:block">
                        <span className={`
                          text-xs font-medium px-2 py-1 rounded-full
                          ${t.status === 'completed' 
                            ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" 
                            : "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400"
                          }
                        `}>
                          {t.status}
                        </span>
                      </div>
                      
                      <div className="col-span-6 md:col-span-2 text-right">
                        <span className={`font-bold font-mono ${isIncoming ? "text-green-600" : "text-foreground"}`}>
                          {isIncoming ? "+" : "-"}${Number(t.amount).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </Layout>
  );
}
