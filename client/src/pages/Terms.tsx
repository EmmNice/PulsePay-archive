import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";

export default function Terms() {
  return (
    <Layout>
      <div className="max-w-3xl mx-auto space-y-6">
        <div>
          <h1 className="text-3xl font-bold">Terms of Service</h1>
          <p className="text-muted-foreground">The rules for using PayPulse.</p>
        </div>
        <Card className="border-none shadow-lg">
          <CardHeader>
            <CardTitle>Terms of Service – PayPulse</CardTitle>
            <CardDescription>Effective Date: 2026</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4 text-sm text-muted-foreground">
            <p>Your wallet stores value for use within the PayPulse platform only.</p>
            <p>You may transfer wallet funds to other PayPulse users within the app.</p>
            <p>Funds deposited into PayPulse cannot be withdrawn externally at this time.</p>
            <p>You cannot spend more than your available balance. Transactions exceeding your balance will be rejected.</p>
            <p>All transactions are recorded and may be irreversible once completed.</p>
            <p>Accounts may be suspended for suspicious activity, policy violations, or security concerns.</p>
            <p className="text-foreground font-medium">Contact: support@paypulse.ng</p>
          </CardContent>
        </Card>
      </div>
    </Layout>
  );
}