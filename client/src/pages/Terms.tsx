import { Link } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

export default function Terms() {
  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-3xl mx-auto space-y-6 px-4 py-8">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Terms of Service</h1>
            <p className="text-muted-foreground">The rules for using PayPulse.</p>
          </div>
          <Link href="/">
            <Button variant="outline" data-testid="button-home-terms">Home</Button>
          </Link>
        </div>
        <Card className="border-none shadow-lg">
          <CardHeader>
            <CardTitle>Terms of Service – PayPulse</CardTitle>
            <CardDescription>Effective Date: 2026</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4 text-sm text-muted-foreground">
            <p>Your wallet stores value for use within the PayPulse platform only.</p>
            <p>Wallet funds can only be used for in-app services such as airtime, data, electricity, and bill payments.</p>
            <p>Funds deposited into PayPulse cannot be withdrawn externally at this time.</p>
            <p>You cannot spend more than your available balance. Transactions exceeding your balance will be rejected.</p>
            <p>All transactions are recorded and may be irreversible once completed.</p>
            <p>Accounts may be suspended for suspicious activity, policy violations, or security concerns.</p>
            <p className="text-foreground font-medium">Contact: support@paypulse.ng</p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}