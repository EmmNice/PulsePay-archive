import { Link } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

export default function Privacy() {
  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-3xl mx-auto space-y-6 px-4 py-8">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Privacy Policy</h1>
            <p className="text-muted-foreground">How PayPulse handles your personal information.</p>
          </div>
          <Link href="/">
            <Button variant="outline" data-testid="button-home-privacy">Home</Button>
          </Link>
        </div>
        <Card className="border-none shadow-lg">
          <CardHeader>
            <CardTitle>Privacy Policy – PayPulse</CardTitle>
            <CardDescription>We respect your privacy and protect your data.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4 text-sm text-muted-foreground">
            <p>We may collect your full name, contact details, account information, wallet activity, transaction activity, device details, and usage data.</p>
            <p>We use this information to create and manage your account, process wallet funding and in-app payments, improve security, prevent fraud, and communicate important updates.</p>
            <p>We do not sell your data. We may share data with payment providers when funding is enabled and with authorities if required by law.</p>
            <p>You can request access, correction, or deletion of your data.</p>
            <p className="text-foreground font-medium">Contact: support@paypulse.ng</p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}