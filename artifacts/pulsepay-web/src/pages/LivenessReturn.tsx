import { ShieldCheck } from "lucide-react";

/**
 * Where the identity-check provider's hosted selfie page sends the customer when they finish
 * (account recovery). This page decides nothing and reads nothing: the app asks the server, and the
 * server asks the provider directly. Query parameters the provider appends are ignored on purpose.
 */
export default function LivenessReturn() {
  return (
    <div className="min-h-screen w-full flex flex-col items-center justify-center px-6 bg-background text-center">
      <ShieldCheck className="h-12 w-12 text-primary mb-4" aria-hidden="true" />
      <h1 className="text-xl font-semibold text-foreground">Selfie check finished</h1>
      <p className="mt-2 max-w-sm text-muted-foreground">
        Close this page and go back to the PulsePay app. We'll check the result there.
      </p>
    </div>
  );
}
